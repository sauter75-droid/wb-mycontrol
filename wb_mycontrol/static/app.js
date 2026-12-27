// Фронтенд встроенного модуля WB MyControl.
// Работает напрямую с Python-движком на контроллере Wiren Board (или на ПК в режиме теста).

(function () {
  'use strict';

  function uid(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 9);
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let config = { name: 'Мой объект', mqtt: { host: '127.0.0.1', port: 1883 }, engineEnabled: true, nightMode: { autoSchedule: true, start: '23:00', end: '07:00', manualOverride: null }, deviceAliases: {}, rooms: [], outputs: [], curtains: [], heating: [], scenes: [], motionRules: [], autoRules: [] };
  let runtimeState = { isNight: false, curtains: {}, heating: {}, motion: {}, autoRules: {}, logs: [] };
  let activeAutoCategory = 'motion';
  let activeSceneCategory = 'all';
  let activeDevCategory = 'all';
  let devFilterSearch = '';
  let devFilterRoom = '';
  let devFilterType = '';
  let discoveredSensors = [];
  let discoveredInputs = new Set();
  let selectedRoomId = null;
  let selectedKeyRef = null;
  let captureListening = false;
  let lastCaptureTime = 0;
  let lastCapturedKeyRef = null;
  let demoMode = false;
  let toggleTracker = {};

  const POST_TYPES = [
    { value: '1gang', label: '1 клавиша' },
    { value: '2gang', label: '2 клавиши' },
    { value: '3gang', label: '3 клавиши' },
    { value: 'socket', label: 'Розетка' },
    { value: 'thermostat', label: 'Термостат' },
    { value: 'empty', label: 'Пусто' },
  ];

  const LOAD_TYPES = {
    light: 'Свет (реле)',
    dimmer: 'Диммер / лента',
    curtain: 'Штора / привод',
    heating: 'Тёплый пол',
    vent: 'Вентиляция / бризер',
    breaker: 'Контроль автомата',
    input: 'Вход кнопки',
    sensor: 'Датчик',
    other: 'Другое',
  };

  // Определение категории физического модуля WB (реле / диммеры / входы и автоматы / датчики)
  function detectDeviceCategory(topic, loadType) {
    const low = String(topic || '').toLowerCase();
    const dev = low.split('/')[0] || '';
    if (loadType === 'breaker' || loadType === 'input' || dev.includes('mcm') || dev.includes('hvd') || dev.includes('wd14') || dev.includes('wbio-di') || low.includes('/input') || low.includes('_in') || low.includes('_dr')) {
      return 'inputs';
    }
    if (loadType === 'dimmer' || dev.includes('wb-led') || dev.includes('mdm') || dev.includes('mao') || dev.includes('dali') || dev.includes('mrgbw')) {
      return 'dimmer';
    }
    if (loadType === 'sensor' || loadType === 'vent' || dev.includes('msw') || dev.includes('m1w2') || dev.includes('mai') || dev.includes('mwac') || dev.includes('map') || dev.includes('opentherm') || dev.includes('w1')) {
      return 'sensors';
    }
    return 'relay';
  }

  const ACTION_LABELS = {
    toggle: 'Вкл/Выкл',
    on: 'Включить',
    off: 'Выключить',
    run_scene: 'Запустить сцену',
    scene_cycle: 'Перебор 2 групп',
    curtain_toggle: 'Штора (Откр/Стоп/Закр)',
    curtain_open: 'Штора Открыть',
    curtain_close: 'Штора Закрыть',
    room_off: 'Выкл всё в комнате',
    home_off: 'Выкл всё на объекте',
    dim: 'Яркость диммера',
    none: 'Не используется',
  };

  function createKey(idx) {
    return {
      id: uid('key'), index: idx, label: '', input: '', currentOutput: '',
      shortAction: 'toggle', shortTarget: '', shortTarget2: '',
      doubleAction: 'none', doubleTarget: '', longAction: 'none', longTarget: '', note: '',
    };
  }

  function createPost(type) {
    const t = type || '1gang';
    const n = t === '3gang' ? 3 : t === '2gang' ? 2 : t === '1gang' ? 1 : 0;
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(createKey(i));
    return { id: uid('post'), type: t, keys };
  }

  function createFrame(title, rows, cols) {
    const grid = [];
    for (let r = 0; r < rows; r++) {
      const row = [];
      for (let c = 0; c < cols; c++) row.push(createPost('1gang'));
      grid.push(row);
    }
    return { id: uid('frame'), title: title || 'Блок выключателей', rows, cols, grid };
  }

  function getRoom(id) {
    return (config.rooms || []).find((r) => r.id === id) || null;
  }

  function getOutputInfo(topic) {
    return (config.outputs || []).find((o) => o.topic === topic) || null;
  }

  function getSelectedKey() {
    if (!selectedKeyRef) return null;
    const room = getRoom(selectedKeyRef.roomId);
    if (!room) return null;
    const frame = room.frames.find((f) => f.id === selectedKeyRef.frameId);
    if (!frame || !frame.grid[selectedKeyRef.r] || !frame.grid[selectedKeyRef.r][selectedKeyRef.c]) return null;
    return frame.grid[selectedKeyRef.r][selectedKeyRef.c].keys[selectedKeyRef.keyIndex] || null;
  }

  function hasConflict(key) {
    return Boolean(key && key.currentOutput && key.shortTarget && key.currentOutput.trim() !== key.shortTarget.trim());
  }

  // Сохранение конфигурации напрямую в Python-движок на контроллере
  let saveTimer = null;
  function scheduleApply(immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    const send = async () => {
      try {
        await fetch('api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(config),
        });
      } catch (_) {}
    };
    if (immediate) send();
    else saveTimer = setTimeout(send, 450);
  }

  // ============================================================================
  // Вкладка 1: Помещения, рамки и редактор клавиши
  // ============================================================================

  function renderRooms() {
    const ul = document.getElementById('roomsList');
    ul.innerHTML = '';
    (config.rooms || []).forEach((room) => {
      let keyCnt = 0;
      room.frames.forEach((f) => f.grid.forEach((row) => row.forEach((p) => { keyCnt += p.keys.length; })));
      const li = document.createElement('li');
      li.className = 'room-item' + (room.id === selectedRoomId ? ' active' : '');
      li.innerHTML = `<span>${escapeHtml(room.name)}</span><span class="room-count">${room.frames.length} / ${keyCnt}</span>`;
      li.onclick = () => {
        selectedRoomId = room.id;
        selectedKeyRef = null;
        stopCapture();
        renderAll();
      };
      ul.appendChild(li);
    });
  }

  function renderFrames() {
    const room = getRoom(selectedRoomId);
    document.getElementById('currentRoomTitle').textContent = room ? room.name : 'Нет помещения';
    const container = document.getElementById('framesContainer');
    container.innerHTML = '';
    if (!room) return;

    if (!room.frames.length) {
      container.innerHTML = '<div class="panel-card empty-state">Нет блоков выключателей. Нажмите "+ Добавить блок выключателей".</div>';
      return;
    }

    room.frames.forEach((frame) => {
      const card = document.createElement('div');
      card.className = 'frame-card';

      const header = document.createElement('div');
      header.className = 'frame-header';

      const tInput = document.createElement('input');
      tInput.className = 'frame-title-input';
      tInput.value = frame.title;
      tInput.onchange = () => { frame.title = tInput.value.trim() || 'Блок'; scheduleApply(); };

      const controls = document.createElement('div');
      controls.className = 'frame-controls';
      controls.innerHTML = `
        <label>Рядов: <select class="sel-rows">${[1, 2, 3, 4].map((n) => `<option value="${n}" ${frame.rows === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>Постов: <select class="sel-cols">${[1, 2, 3, 4, 5, 6].map((n) => `<option value="${n}" ${frame.cols === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <button class="btn btn-sm btn-danger-outline btn-del-frame">Удалить</button>
      `;
      controls.querySelector('.sel-rows').onchange = (e) => { resizeFrame(frame, Number(e.target.value), frame.cols); scheduleApply(); renderAll(); };
      controls.querySelector('.sel-cols').onchange = (e) => { resizeFrame(frame, frame.rows, Number(e.target.value)); scheduleApply(); renderAll(); };
      controls.querySelector('.btn-del-frame').onclick = () => {
        if (!confirm(`Удалить блок "${frame.title}"?`)) return;
        room.frames = room.frames.filter((f) => f.id !== frame.id);
        selectedKeyRef = null;
        scheduleApply();
        renderAll();
      };

      header.appendChild(tInput);
      header.appendChild(controls);
      card.appendChild(header);

      const wall = document.createElement('div');
      wall.className = 'wall-frame';

      frame.grid.forEach((row, r) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'wall-row';
        row.forEach((post, c) => {
          const postEl = document.createElement('div');
          postEl.className = 'wall-post';

          const pHead = document.createElement('div');
          pHead.className = 'post-header';
          pHead.innerHTML = `<span>Р${r + 1}-П${c + 1}</span>`;

          const typeSel = document.createElement('select');
          typeSel.className = 'post-type-select';
          POST_TYPES.forEach((pt) => {
            const opt = document.createElement('option');
            opt.value = pt.value;
            opt.textContent = pt.label;
            if (post.type === pt.value) opt.selected = true;
            typeSel.appendChild(opt);
          });
          typeSel.onchange = () => {
            post.type = typeSel.value;
            const need = post.type === '3gang' ? 3 : post.type === '2gang' ? 2 : post.type === '1gang' ? 1 : 0;
            while (post.keys.length < need) post.keys.push(createKey(post.keys.length));
            if (post.keys.length > need) post.keys = post.keys.slice(0, need);
            selectedKeyRef = null;
            scheduleApply();
            renderAll();
          };
          pHead.appendChild(typeSel);
          postEl.appendChild(pHead);

          if (!post.keys.length) {
            const stub = document.createElement('div');
            stub.className = 'post-non-switch';
            stub.textContent = POST_TYPES.find((x) => x.value === post.type)?.label || 'Пусто';
            postEl.appendChild(stub);
          } else {
            const keysWrap = document.createElement('div');
            keysWrap.className = 'post-keys';
            post.keys.forEach((key, ki) => {
              const isSel = selectedKeyRef && selectedKeyRef.frameId === frame.id && selectedKeyRef.r === r && selectedKeyRef.c === c && selectedKeyRef.keyIndex === ki;
              const conflict = hasConflict(key);
              const configured = Boolean(
                key.input &&
                  (key.shortTarget ||
                    ['room_off', 'home_off'].includes(key.shortAction) ||
                    (key.doubleAction && key.doubleAction !== 'none') ||
                    (key.longAction && key.longAction !== 'none'))
              );
              const kEl = document.createElement('div');
              kEl.className = 'switch-key' + (isSel ? ' selected' : '') + (conflict ? ' conflict' : configured ? ' configured' : '');

              const outInfo = getOutputInfo(key.shortTarget);
              const curtInfo = (config.curtains || []).find((x) => x.id === key.shortTarget);
              const sceneInfo = (config.scenes || []).find((x) => x.id === key.shortTarget);
              const isSceneKey = key.shortAction === 'run_scene' || key.doubleAction === 'run_scene' || key.longAction === 'run_scene';
              kEl.className = 'switch-key' + (isSel ? ' selected' : '') + (conflict ? ' conflict' : isSceneKey ? ' is-scene' : configured ? ' configured' : '');
              const autoShortTitle =
                key.shortAction === 'home_off'
                  ? 'Мастер: всё выкл'
                  : key.shortAction === 'room_off'
                  ? 'Выкл комнату'
                  : sceneInfo
                  ? sceneInfo.name
                  : curtInfo
                  ? curtInfo.name
                  : outInfo
                  ? outInfo.name
                  : '';
              const title = key.label || autoShortTitle || `Кл ${ki + 1}`;
              let badges = '';
              if (conflict) badges += '<span class="mini-tag warn">Переназначен</span>';
              else if (key.shortAction === 'run_scene') badges += '<span class="mini-tag scene">СЦЕНА</span>';
              else if (configured) badges += '<span class="mini-tag ok">Настроен</span>';
              if (key.doubleAction && key.doubleAction !== 'none') {
                const dScene = (config.scenes || []).find((x) => x.id === key.doubleTarget);
                badges += key.doubleAction === 'run_scene'
                  ? `<span class="mini-tag scene">2x: ${escapeHtml(dScene ? dScene.name : 'Сцена')}</span>`
                  : '<span class="mini-tag">2x</span>';
              }
              if (key.longAction && key.longAction !== 'none') {
                const lScene = (config.scenes || []).find((x) => x.id === key.longTarget);
                if (key.longAction === 'run_scene') {
                  badges += `<span class="mini-tag scene">Удерж: ${escapeHtml(lScene ? lScene.name : 'Сцена')}</span>`;
                } else {
                  const lTag = key.longAction === 'home_off' ? 'Удерж: Всё выкл' : key.longAction === 'room_off' ? 'Удерж: Комн' : 'Удерж';
                  badges += `<span class="mini-tag">${escapeHtml(lTag)}</span>`;
                }
              }

              kEl.innerHTML = `<div class="key-title">${escapeHtml(title)}</div><div class="key-meta">${escapeHtml(key.input || 'Нет входа')}</div><div class="key-badges">${badges}</div>`;
              kEl.onclick = () => {
                selectedKeyRef = { roomId: room.id, frameId: frame.id, r, c, keyIndex: ki };
                stopCapture();
                renderFrames();
                renderKeyEditor();
              };
              keysWrap.appendChild(kEl);
            });
            postEl.appendChild(keysWrap);
          }
          rowEl.appendChild(postEl);
        });
        wall.appendChild(rowEl);
      });
      card.appendChild(wall);
      container.appendChild(card);
    });
  }

  function resizeFrame(frame, nr, nc) {
    const ng = [];
    for (let r = 0; r < nr; r++) {
      const row = [];
      for (let c = 0; c < nc; c++) {
        row.push(frame.grid[r] && frame.grid[r][c] ? frame.grid[r][c] : createPost('1gang'));
      }
      ng.push(row);
    }
    frame.rows = nr;
    frame.cols = nc;
    frame.grid = ng;
  }

  function renderKeyEditor() {
    const key = getSelectedKey();
    document.getElementById('keyEditorEmpty').classList.toggle('hidden', Boolean(key));
    document.getElementById('keyEditorBody').classList.toggle('hidden', !key);
    document.getElementById('keyPosBadge').textContent = key
      ? `Р${selectedKeyRef.r + 1}-П${selectedKeyRef.c + 1}-К${selectedKeyRef.keyIndex + 1}`
      : 'Не выбрана';
    if (!key) return;

    populateSelects();
    document.getElementById('keLabel').value = key.label || '';
    document.getElementById('keInput').value = key.input || '';
    document.getElementById('keCurrentOutput').value = key.currentOutput || '';
    document.getElementById('keShortAction').value = key.shortAction || 'toggle';
    document.getElementById('keShortTarget').value = key.shortTarget || '';
    document.getElementById('keShortTarget2').value = key.shortTarget2 || '';
    document.getElementById('keDoubleAction').value = key.doubleAction || 'none';
    document.getElementById('keDoubleTarget').value = key.doubleTarget || '';
    document.getElementById('keLongAction').value = key.longAction || 'none';
    document.getElementById('keLongTarget').value = key.longTarget || '';
    document.getElementById('keNote').value = key.note || '';
    updateKeyEditorVisibility(key);
  }

  function updateKeyEditorVisibility(key) {
    const sa = key.shortAction;
    document.getElementById('keShortTargetWrap').classList.toggle('hidden', ['room_off', 'home_off', 'none'].includes(sa));
    document.getElementById('keShortTarget2Wrap').classList.toggle('hidden', sa !== 'scene_cycle');
    document.getElementById('keDoubleTargetWrap').classList.toggle('hidden', ['none', 'room_off', 'home_off'].includes(key.doubleAction));
    document.getElementById('keLongTargetWrap').classList.toggle('hidden', ['none', 'room_off', 'home_off'].includes(key.longAction));
    document.getElementById('conflictAlert').classList.toggle('hidden', !hasConflict(key));

    // Заполняем каждый список строго под выбранный тип действия (сцены отдельно, шторы отдельно, реле/диммеры отдельно)
    fillTargetSelectByAction('keShortTarget', sa, key.shortTarget);
    fillTargetSelectByAction('keShortTarget2', 'toggle', key.shortTarget2);
    fillTargetSelectByAction('keDoubleTarget', key.doubleAction, key.doubleTarget);
    fillTargetSelectByAction('keLongTarget', key.longAction, key.longTarget);
  }

  function fillTargetSelectByAction(selectId, action, selectedVal) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const opts = [];

    if (action === 'run_scene') {
      const scenes = config.scenes || [];
      if (!scenes.length) {
        opts.push('<option value="">-- Сначала добавьте сцену во вкладке 3. Сцены --</option>');
      } else {
        opts.push('<option value="">-- Выберите сцену --</option>');
        scenes.forEach((s) => {
          opts.push(`<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`);
        });
      }
    } else if (action && action.startsWith('curtain_')) {
      const curtains = config.curtains || [];
      if (!curtains.length) {
        opts.push('<option value="">-- Сначала добавьте штору во вкладке 5. Шторы --</option>');
      } else {
        opts.push('<option value="">-- Выберите штору --</option>');
        curtains.forEach((c) => {
          opts.push(`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`);
        });
      }
    } else {
      opts.push('<option value="">-- Выберите выход (реле / диммер) --</option>');
      const visibleOuts = (config.outputs || []).filter((o) => !o.hidden && !['input', 'sensor', 'breaker'].includes(o.loadType));
      // Группируем выходы по помещениям для удобства
      const byRoom = {};
      visibleOuts.forEach((o) => {
        const r = getRoom(o.roomId);
        const grp = r ? r.name : 'Без помещения';
        if (!byRoom[grp]) byRoom[grp] = [];
        byRoom[grp].push(o);
      });
      Object.keys(byRoom).sort().forEach((grp) => {
        opts.push(`<optgroup label="${escapeHtml(grp)}">`);
        byRoom[grp].forEach((o) => {
          opts.push(`<option value="${escapeHtml(o.topic)}">${escapeHtml(o.name || o.topic)} [${escapeHtml(o.topic)}]</option>`);
        });
        opts.push('</optgroup>');
      });
    }

    sel.innerHTML = opts.join('');
    sel.value = selectedVal || '';
  }

  function populateSelects() {
    const key = getSelectedKey();
    if (key) {
      fillTargetSelectByAction('keShortTarget', key.shortAction, key.shortTarget);
      fillTargetSelectByAction('keShortTarget2', 'toggle', key.shortTarget2);
      fillTargetSelectByAction('keDoubleTarget', key.doubleAction, key.doubleTarget);
      fillTargetSelectByAction('keLongTarget', key.longAction, key.longTarget);
    }

    document.getElementById('inputsDatalist').innerHTML = Array.from(discoveredInputs)
      .sort()
      .map((x) => `<option value="${escapeHtml(x)}"></option>`)
      .join('');
    document.getElementById('outputsDatalist').innerHTML = (config.outputs || [])
      .map((o) => `<option value="${escapeHtml(o.topic)}">${escapeHtml(o.name)}</option>`)
      .join('');
  }

  // ============================================================================
  // Вкладка 2: Устройства и каналы (группировка по модулям, категории и фильтры)
  // ============================================================================

  function renderOutputs() {
    const container = document.getElementById('devicesGroupedContainer');
    if (!container) return;

    // Обновляем выпадающий фильтр помещений
    const fltRoomEl = document.getElementById('fltRoom');
    if (fltRoomEl) {
      const curR = fltRoomEl.value;
      fltRoomEl.innerHTML = '<option value="">Все помещения</option><option value="__none__">Без помещения</option>' +
        (config.rooms || []).map((r) => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');
      fltRoomEl.value = curR;
    }

    const q = (devFilterSearch || '').toLowerCase().trim();
    const filtered = (config.outputs || []).filter((o) => {
      const isHidden = Boolean(o.hidden);
      if (activeDevCategory === 'hidden') {
        if (!isHidden) return false;
      } else {
        if (isHidden) return false;
        if (activeDevCategory !== 'all') {
          const cat = detectDeviceCategory(o.topic, o.loadType);
          if (cat !== activeDevCategory) return false;
        }
      }
      if (devFilterRoom === '__none__' && o.roomId) return false;
      if (devFilterRoom && devFilterRoom !== '__none__' && o.roomId !== devFilterRoom) return false;
      if (devFilterType && o.loadType !== devFilterType) return false;
      if (q) {
        const devId = (o.topic || '').split('/')[0];
        const alias = ((config.deviceAliases || {})[devId] || '').toLowerCase();
        const hay = `${o.topic || ''} ${o.name || ''} ${alias}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    container.innerHTML = '';
    if (!filtered.length) {
      container.innerHTML = '<div class="empty-state">Нет каналов по выбранному фильтру. Нажмите "Обновить с WB" или выберите другую категорию.</div>';
      return;
    }

    // Группировка по физическому модулю (часть топика до "/")
    const groups = {};
    filtered.forEach((o) => {
      const devId = (o.topic || 'other').split('/')[0];
      if (!groups[devId]) groups[devId] = [];
      groups[devId].push(o);
    });

    config.deviceAliases = config.deviceAliases || {};
    const catLabels = { relay: 'Реле', dimmer: 'Диммер / лента', inputs: 'Входы / автоматы', sensors: 'Датчики / климат' };

    Object.keys(groups).sort().forEach((devId) => {
      const list = groups[devId];
      const cat = detectDeviceCategory(list[0].topic, list[0].loadType);
      const card = document.createElement('div');
      card.className = 'dev-group-card';

      const head = document.createElement('div');
      head.className = 'dev-group-head';
      head.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="dev-group-id">${escapeHtml(devId)}</span>
          <span class="mini-tag">${catLabels[cat] || 'Модуль'}</span>
          <span class="muted">${list.length} кан.</span>
          <input class="dev-group-alias" value="${escapeHtml(config.deviceAliases[devId] || '')}" placeholder="Название модуля (напр. Щит 1 эт: Автоматы HVD16)" />
        </div>
        <button class="btn btn-sm btn-outline btn-hide-group">${activeDevCategory === 'hidden' ? 'Показать весь модуль' : 'Скрыть весь модуль'}</button>
      `;
      head.querySelector('.dev-group-alias').onchange = (e) => {
        config.deviceAliases[devId] = e.target.value.trim();
        scheduleApply();
      };
      head.querySelector('.btn-hide-group').onclick = () => {
        const makeHidden = activeDevCategory !== 'hidden';
        list.forEach((item) => { item.hidden = makeHidden; });
        scheduleApply();
        renderOutputs();
        populateSelects();
      };
      card.appendChild(head);

      const tblWrap = document.createElement('div');
      tblWrap.className = 'table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'data-table';
      tbl.innerHTML = '<thead><tr><th>Канал WB</th><th>Название</th><th>Помещение</th><th>Тип</th><th>Проверка</th><th style="width:90px;">Видимость</th></tr></thead><tbody></tbody>';
      const tbody = tbl.querySelector('tbody');

      list.forEach((o) => {
        const tr = document.createElement('tr');
        const rOpts = ['<option value="">Не задано</option>'].concat(
          (config.rooms || []).map((r) => `<option value="${r.id}" ${o.roomId === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`)
        ).join('');
        const tOpts = Object.keys(LOAD_TYPES).map((k) => `<option value="${k}" ${o.loadType === k ? 'selected' : ''}>${LOAD_TYPES[k]}</option>`).join('');
        const canTest = !['input', 'sensor', 'breaker'].includes(o.loadType);

        tr.innerHTML = `
          <td><input class="f-topic" value="${escapeHtml(o.topic)}" /></td>
          <td><input class="f-name" value="${escapeHtml(o.name || '')}" placeholder="Понятное название" /></td>
          <td><select class="f-room">${rOpts}</select></td>
          <td><select class="f-type">${tOpts}</select></td>
          <td>${canTest ? '<button class="btn btn-sm btn-outline btn-blink">Тест</button>' : '<span class="muted">только чтение</span>'}</td>
          <td><button class="btn btn-sm btn-outline btn-toggle-hide">${o.hidden ? 'Показать' : 'Скрыть'}</button></td>
        `;
        tr.querySelector('.f-topic').onchange = (e) => { o.topic = e.target.value.trim(); scheduleApply(); populateSelects(); };
        tr.querySelector('.f-name').onchange = (e) => { o.name = e.target.value.trim(); scheduleApply(); renderFrames(); populateSelects(); };
        tr.querySelector('.f-room').onchange = (e) => { o.roomId = e.target.value; scheduleApply(); };
        tr.querySelector('.f-type').onchange = (e) => { o.loadType = e.target.value; scheduleApply(); renderOutputs(); populateSelects(); };
        const blinkBtn = tr.querySelector('.btn-blink');
        if (blinkBtn) blinkBtn.onclick = () => blinkOutput(o.topic);
        tr.querySelector('.btn-toggle-hide').onclick = () => {
          o.hidden = !o.hidden;
          scheduleApply();
          renderOutputs();
          populateSelects();
        };
        tbody.appendChild(tr);
      });

      tblWrap.appendChild(tbl);
      card.appendChild(tblWrap);
      container.appendChild(card);
    });
  }

  async function blinkOutput(topic) {
    if (!topic || !topic.includes('/')) return;
    const nxt = toggleTracker[topic] ? '0' : '1';
    toggleTracker[topic] = nxt === '1';
    const resp = await fetch('api/control/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, value: nxt }),
    });
    const data = await resp.json();
    if (!data.ok) alert('Подключитесь к WB или включите Демо-стенд.');
  }

  // ============================================================================
  // Вкладка 3: Сцены ("Кино", "Тёмная комната", "Ушёл из дома")
  // ============================================================================

  const STEP_TYPES = {
    output_on: 'Включить выход',
    output_off: 'Выключить выход',
    dimmer_set: 'Яркость диммера (%)',
    curtain_open: 'Открыть штору',
    curtain_close: 'Закрыть штору',
    curtain_stop: 'Остановить штору',
    room_off: 'Выключить всё в комнате',
    home_off: 'Выключить всё на объекте',
    night_on: 'Включить ночной режим',
    night_off: 'Включить дневной режим',
    night_auto: 'Ночной режим: Авто',
  };

  // Библиотека из 15 готовых шаблонов сцен (пользователь выбирает шаблон и просто подставляет свои устройства)
  const SCENE_TEMPLATES = [
    {
      tplId: 'cinema', cat: 'comfort', name: 'Кино',
      desc: 'Выключает верхний свет, приглушает фоновую ленту до 15% и закрывает шторы.',
      steps: [
        { hint: 'Основной свет (люстра)', type: 'output_off', target: '', value: '0' },
        { hint: 'Дополнительный свет (треки/споты)', type: 'output_off', target: '', value: '0' },
        { hint: 'Фоновая подсветка (лента 15%)', type: 'dimmer_set', target: '', value: '15' },
        { hint: 'Шторы окна', type: 'curtain_close', target: '', value: '' },
      ],
    },
    {
      tplId: 'dark_room', cat: 'comfort', name: 'Тёмная комната',
      desc: 'Полностью гасит всё освещение в выбранном помещении и закрывает шторы.',
      steps: [
        { hint: 'Помещение (выключить весь свет)', type: 'room_off', target: '', value: '' },
        { hint: 'Шторы помещения', type: 'curtain_close', target: '', value: '' },
      ],
    },
    {
      tplId: 'evening_relax', cat: 'comfort', name: 'Вечер / Релакс',
      desc: 'Убирает яркий верхний свет, включает мягкие бра и подсветку на 30%.',
      steps: [
        { hint: 'Основной верхний свет', type: 'output_off', target: '', value: '0' },
        { hint: 'Локальный свет (бра / торшер)', type: 'output_on', target: '', value: '1' },
        { hint: 'Подсветка (лента 30%)', type: 'dimmer_set', target: '', value: '30' },
      ],
    },
    {
      tplId: 'guests', cat: 'comfort', name: 'Гости / Праздник',
      desc: 'Включает парадное освещение, подсветку на 80% и приточную вентиляцию.',
      steps: [
        { hint: 'Основной свет зала', type: 'output_on', target: '', value: '1' },
        { hint: 'Декоративная подсветка (80%)', type: 'dimmer_set', target: '', value: '80' },
        { hint: 'Вентиляция / вытяжка', type: 'output_on', target: '', value: '1' },
      ],
    },
    {
      tplId: 'work_reading', cat: 'comfort', name: 'Работа / Чтение',
      desc: 'Включает рабочий свет на 100%, открывает шторы и отключает лишний фон.',
      steps: [
        { hint: 'Рабочая зона / стол', type: 'output_on', target: '', value: '1' },
        { hint: 'Диммер рабочей зоны (100%)', type: 'dimmer_set', target: '', value: '100' },
        { hint: 'Шторы окна', type: 'curtain_open', target: '', value: '' },
      ],
    },
    {
      tplId: 'bath_spa', cat: 'comfort', name: 'Ванна / СПА',
      desc: 'Приглушает подсветку в санузле до 25% и выключает верхний яркий свет.',
      steps: [
        { hint: 'Верхний свет санузла', type: 'output_off', target: '', value: '0' },
        { hint: 'Подсветка зеркала / ниши (25%)', type: 'dimmer_set', target: '', value: '25' },
        { hint: 'Вытяжной вентилятор', type: 'output_off', target: '', value: '0' },
      ],
    },
    {
      tplId: 'good_morning', cat: 'day', name: 'Доброе утро',
      desc: 'Переводит дом в дневной режим, открывает шторы и мягко включает свет на 40%.',
      steps: [
        { hint: 'Перевести режим в День', type: 'night_off', target: '', value: '' },
        { hint: 'Шторы спальни', type: 'curtain_open', target: '', value: '' },
        { hint: 'Подсветка (40%)', type: 'dimmer_set', target: '', value: '40' },
      ],
    },
    {
      tplId: 'good_night', cat: 'day', name: 'Спокойной ночи',
      desc: 'Включает ночной режим (тихая ночная яркость и эконом-температура), гасит весь свет и закрывает шторы.',
      steps: [
        { hint: 'Включить ночной режим', type: 'night_on', target: '', value: '' },
        { hint: 'Весь свет на объекте', type: 'home_off', target: '', value: '' },
        { hint: 'Шторы', type: 'curtain_close', target: '', value: '' },
      ],
    },
    {
      tplId: 'master_off', cat: 'day', name: 'Мастер-выключатель (кроме исключений)',
      desc: 'Каскадно выключает весь свет на объекте, кроме отмеченных вами исключений (дежурный свет, лестница, вывеска).',
      steps: [
        { hint: 'Весь свет на объекте (кроме отмеченных)', type: 'home_off', target: '', value: '', exclude: [] },
      ],
    },
    {
      tplId: 'away', cat: 'day', name: 'Ушёл из дома',
      desc: 'Каскадно отключает всё освещение на объекте, закрывает шторы и переводит режим в эконом.',
      steps: [
        { hint: 'Выключить весь свет на объекте', type: 'home_off', target: '', value: '' },
        { hint: 'Шторы', type: 'curtain_close', target: '', value: '' },
        { hint: 'Неприоритетные розетки / утюг', type: 'output_off', target: '', value: '0' },
      ],
    },
    {
      tplId: 'welcome_home', cat: 'day', name: 'Пришёл домой',
      desc: 'Включает свет в прихожей и коридоре, переводит режим День/Ночь в Авто.',
      steps: [
        { hint: 'Режим День/Ночь: Авто', type: 'night_auto', target: '', value: '' },
        { hint: 'Свет прихожей', type: 'output_on', target: '', value: '1' },
        { hint: 'Свет коридора / гостиной', type: 'output_on', target: '', value: '1' },
      ],
    },
    {
      tplId: 'cleaning', cat: 'day', name: 'Уборка (всё на 100%)',
      desc: 'Включает максимальное освещение и открывает все шторы для уборки.',
      steps: [
        { hint: 'Основной свет 1', type: 'output_on', target: '', value: '1' },
        { hint: 'Основной свет 2', type: 'output_on', target: '', value: '1' },
        { hint: 'Диммер / лента (100%)', type: 'dimmer_set', target: '', value: '100' },
        { hint: 'Шторы', type: 'curtain_open', target: '', value: '' },
      ],
    },
    {
      tplId: 'hall_open', cat: 'commercial', name: 'Открытие зала / Смены',
      desc: 'Включает свет ресепшн, большого зала, кассы, витрины и вентиляцию одной кнопкой.',
      steps: [
        { hint: 'Освещение ресепшн / входа', type: 'output_on', target: '', value: '1' },
        { hint: 'Освещение большого зала', type: 'output_on', target: '', value: '1' },
        { hint: 'Зона кассы / вывеска', type: 'output_on', target: '', value: '1' },
        { hint: 'Подсветка витрин (100%)', type: 'dimmer_set', target: '', value: '100' },
        { hint: 'Вентиляция зала', type: 'output_on', target: '', value: '1' },
      ],
    },
    {
      tplId: 'hall_close', cat: 'commercial', name: 'Закрытие смены / Всё выкл',
      desc: 'Гасит весь свет по залам, выключает вывески и вентиляцию, оставляя дежурную подсветку.',
      steps: [
        { hint: 'Выключить весь свет на объекте', type: 'home_off', target: '', value: '' },
        { hint: 'Выключить вентиляцию', type: 'output_off', target: '', value: '0' },
        { hint: 'Дежурный свет (оставить включённым)', type: 'output_on', target: '', value: '1' },
      ],
    },
    {
      tplId: 'leak_alarm', cat: 'safety', name: 'Авария: Протечка',
      desc: 'Перекрывает шаровой кран подачи воды и включает световое оповещение.',
      steps: [
        { hint: 'Кран перекрытия воды', type: 'output_on', target: '', value: '1' },
        { hint: 'Световое оповещение / зуммер', type: 'output_on', target: '', value: '1' },
      ],
    },
    {
      tplId: 'turbo_vent', cat: 'safety', name: 'Проветривание / Турбо',
      desc: 'Включает вытяжку и приточку на полную мощность (после готовки, душа или при высоком CO2).',
      steps: [
        { hint: 'Вытяжной вентилятор / ПВУ', type: 'output_on', target: '', value: '1' },
        { hint: 'Уровень скорости (100%)', type: 'dimmer_set', target: '', value: '100' },
      ],
    },
  ];

  function renderSceneCatalog() {
    const grid = document.getElementById('sceneCatalogGrid');
    if (!grid) return;
    const list = SCENE_TEMPLATES.filter((t) => activeSceneCategory === 'all' || t.cat === activeSceneCategory);
    grid.innerHTML = '';

    list.forEach((tpl) => {
      const already = (config.scenes || []).some((s) => (s.name || '').trim().toLowerCase() === tpl.name.toLowerCase());
      const card = document.createElement('div');
      card.className = 'scene-tpl-card' + (already ? ' added' : '');
      card.innerHTML = `
        <div>
          <div class="scene-tpl-title">${escapeHtml(tpl.name)}</div>
          <div class="scene-tpl-desc">${escapeHtml(tpl.desc)}</div>
        </div>
        <div class="scene-tpl-foot">
          <span class="muted">${tpl.steps.length} шага(ов)</span>
          <button class="btn btn-sm ${already ? 'btn-ok' : 'btn-primary'} btn-use-tpl">
            ${already ? 'Уже добавлена' : 'Подключить сцену'}
          </button>
        </div>
      `;
      card.querySelector('.btn-use-tpl').onclick = () => {
        if (already) {
          alert(`Сцена "${tpl.name}" уже есть в списке активных сцен ниже. Просто подставьте в неё ваши устройства.`);
          return;
        }
        config.scenes = config.scenes || [];
        config.scenes.push({
          id: uid('scene'),
          name: tpl.name,
          roomId: selectedRoomId || '',
          steps: tpl.steps.map((st) => ({ ...st })),
        });
        scheduleApply();
        renderScenes();
        populateSelects();
      };
      grid.appendChild(card);
    });
  }

  function renderScenes() {
    const nm = config.nightMode || { start: '23:00', end: '07:00' };
    document.getElementById('nmStart').value = nm.start || '23:00';
    document.getElementById('nmEnd').value = nm.end || '07:00';
    renderSceneCatalog();

    const box = document.getElementById('scenesContainer');
    box.innerHTML = '';
    const scenes = config.scenes || [];
    if (!scenes.length) {
      box.innerHTML = '<div class="empty-state">Выберите нужные шаблоны сцен из библиотеки выше, и они появятся здесь для подстановки ваших устройств.</div>';
      return;
    }

    scenes.forEach((sc, sIdx) => {
      const card = document.createElement('div');
      card.className = 'frame-card';

      const hdr = document.createElement('div');
      hdr.className = 'frame-header';
      hdr.innerHTML = `
        <input class="frame-title-input sc-name" value="${escapeHtml(sc.name || '')}" />
        <div class="workspace-actions">
          <button class="btn btn-sm btn-ok btn-run-sc">Запустить сейчас</button>
          <button class="btn btn-sm btn-outline btn-add-step">+ Добавить шаг</button>
          <button class="btn btn-sm btn-danger-outline btn-del-sc">Удалить сцену</button>
        </div>
      `;
      hdr.querySelector('.sc-name').onchange = (e) => { sc.name = e.target.value.trim() || 'Сцена'; scheduleApply(); populateSelects(); renderSceneCatalog(); };
      hdr.querySelector('.btn-run-sc').onclick = async () => {
        await fetch('api/scene/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: sc.id }) });
      };
      hdr.querySelector('.btn-add-step').onclick = () => {
        sc.steps = sc.steps || [];
        sc.steps.push({ hint: 'Новый шаг', type: 'output_off', target: '', value: '0' });
        scheduleApply();
        renderScenes();
      };
      hdr.querySelector('.btn-del-sc').onclick = () => {
        if (!confirm(`Удалить сцену "${sc.name}"?`)) return;
        config.scenes.splice(sIdx, 1);
        scheduleApply();
        renderScenes();
        populateSelects();
      };
      card.appendChild(hdr);

      const tbl = document.createElement('table');
      tbl.className = 'data-table';
      tbl.innerHTML = '<thead><tr><th>Роль / Описание шага</th><th>Действие</th><th>Устройство / Помещение</th><th>Значение</th><th></th></tr></thead><tbody></tbody>';
      const tbody = tbl.querySelector('tbody');

      (sc.steps || []).forEach((st, stIdx) => {
        const tr = document.createElement('tr');
        const typeOpts = Object.keys(STEP_TYPES).map((k) => `<option value="${k}" ${st.type === k ? 'selected' : ''}>${STEP_TYPES[k]}</option>`).join('');

        let tgtOpts = '<option value="">-- не требуется --</option>';
        if (st.type === 'room_off') {
          tgtOpts = '<option value="">-- выберите помещение --</option>' + (config.rooms || []).map((r) => `<option value="${r.id}" ${st.target === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`).join('');
        } else if (st.type.startsWith('curtain_')) {
          tgtOpts = '<option value="">-- выберите штору --</option>' + (config.curtains || []).map((c) => `<option value="${c.id}" ${st.target === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
        } else if (['output_on', 'output_off', 'dimmer_set'].includes(st.type)) {
          tgtOpts = '<option value="">-- выберите выход --</option>' + (config.outputs || []).filter((o) => !o.hidden && !['input', 'sensor', 'breaker'].includes(o.loadType)).map((o) => `<option value="${escapeHtml(o.topic)}" ${st.target === o.topic ? 'selected' : ''}>${escapeHtml(o.name || o.topic)} [${escapeHtml(o.topic)}]</option>`).join('');
        }

        const activeLights = (config.outputs || []).filter((o) => !o.hidden && (o.loadType === 'light' || o.loadType === 'dimmer'));
        let exclHtml = '';
        if (st.type === 'home_off' || st.type === 'room_off') {
          const exclList = Array.isArray(st.exclude) ? st.exclude : [];
          const cand = st.type === 'room_off' && st.target ? activeLights.filter((o) => o.roomId === st.target) : activeLights;
          exclHtml = `
            <details style="margin-top:6px;">
              <summary style="cursor:pointer;font-size:11px;color:#1f6feb;font-weight:600;">Исключения (не выключать): выбрано ${exclList.length}</summary>
              <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;padding:6px;background:#f8fafc;border:1px solid #d8dee6;border-radius:6px;max-height:140px;overflow:auto;">
                ${
                  cand.length
                    ? cand
                        .map(
                          (o) => `<label style="font-size:11px;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;">
                            <input type="checkbox" class="st-excl-cb" value="${escapeHtml(o.topic)}" ${exclList.includes(o.topic) ? 'checked' : ''} />
                            ${escapeHtml(o.name || o.topic)}
                          </label>`
                        )
                        .join('')
                    : '<span class="muted">Сначала добавьте выходы во вкладке 2</span>'
                }
              </div>
            </details>`;
        }

        tr.innerHTML = `
          <td><input class="st-hint" value="${escapeHtml(st.hint || '')}" placeholder="Описание шага" /></td>
          <td><select class="st-type">${typeOpts}</select></td>
          <td><select class="st-tgt">${tgtOpts}</select>${exclHtml}</td>
          <td><input class="st-val" value="${escapeHtml(st.value || '')}" placeholder="напр. 15" style="width:82px;" /></td>
          <td><button class="btn btn-sm btn-danger-outline btn-del-st">X</button></td>
        `;
        tr.querySelector('.st-hint').onchange = (e) => { st.hint = e.target.value.trim(); scheduleApply(); };
        tr.querySelector('.st-type').onchange = (e) => { st.type = e.target.value; st.target = ''; st.exclude = []; scheduleApply(); renderScenes(); };
        tr.querySelector('.st-tgt').onchange = (e) => { st.target = e.target.value; scheduleApply(); if (st.type === 'room_off') renderScenes(); };
        tr.querySelector('.st-val').onchange = (e) => { st.value = e.target.value.trim(); scheduleApply(); };
        tr.querySelectorAll('.st-excl-cb').forEach((cb) => {
          cb.onchange = () => {
            const set = new Set(Array.isArray(st.exclude) ? st.exclude : []);
            if (cb.checked) set.add(cb.value);
            else set.delete(cb.value);
            st.exclude = Array.from(set);
            scheduleApply();
            const sum = tr.querySelector('summary');
            if (sum) sum.textContent = `Исключения (не выключать): выбрано ${st.exclude.length}`;
          };
        });
        tr.querySelector('.btn-del-st').onclick = () => { sc.steps.splice(stIdx, 1); scheduleApply(); renderScenes(); };
        tbody.appendChild(tr);
      });

      card.appendChild(tbl);
      box.appendChild(card);
    });
  }

  // Классификация канала датчика по виду события (чтобы не копаться в универсальном датчике)
  function detectSensorKind(topic, type) {
    const low = String(topic || '').toLowerCase();
    const ct = String(type || '').toLowerCase();
    if (low.includes('motion') || low.includes('presence')) return 'motion';
    if (low.includes('sound') || low.includes('noise') || ct === 'sound_level') return 'sound';
    if (low.includes('co2') || low.includes('voc') || ct === 'concentration') return 'co2';
    if (low.includes('humid') || ct === 'rel_humidity') return 'humidity';
    if (low.includes('temp') || low.includes('external sensor') || ct === 'temperature') return 'temperature';
    if (low.includes('illum') || low.includes('lux') || ct === 'illuminance') return 'illuminance';
    if (low.includes('leak') || low.includes('water') || low.includes('mwac')) return 'leak';
    if (low.includes('input') || low.includes('in')) return 'contact';
    return 'other';
  }

  function buildSensorOptions(filterKind, currentTopic) {
    let list = discoveredSensors;
    if (filterKind && filterKind !== 'any') {
      const matched = discoveredSensors.filter((s) => s.kind === filterKind || (filterKind === 'motion' && s.kind === 'contact'));
      if (matched.length > 0) list = matched;
    }
    const seen = new Set();
    const opts = ['<option value="">-- Выберите датчик с контроллера --</option>'];
    list.forEach((s) => {
      if (seen.has(s.topic)) return;
      seen.add(s.topic);
      opts.push(`<option value="${escapeHtml(s.topic)}" ${currentTopic === s.topic ? 'selected' : ''}>${escapeHtml(s.label)} [${escapeHtml(s.topic)}]</option>`);
    });
    if (currentTopic && !seen.has(currentTopic)) {
      opts.push(`<option value="${escapeHtml(currentTopic)}" selected>${escapeHtml(currentTopic)} (текущий)</option>`);
    }
    return opts.join('');
  }

  // ============================================================================
  // Вкладка 4: Помощник сценариев по датчикам (по категориям)
  // ============================================================================

  const TRIGGER_KINDS = {
    motion: { label: 'На движение', defThresh: 60, defReset: 10 },
    sound: { label: 'На шум (дБ)', defThresh: 65, defReset: 50 },
    humidity: { label: 'На влажность (%)', defThresh: 65, defReset: 55 },
    co2: { label: 'На CO2 (ppm)', defThresh: 1000, defReset: 850 },
    temperature: { label: 'На температуру (C)', defThresh: 26, defReset: 24 },
    illuminance: { label: 'На освещённость (лк)', defThresh: 50, defReset: 80 },
    leak: { label: 'На протечку / контакт', defThresh: 1, defReset: 0 },
    any: { label: 'Любой параметр WB', defThresh: 1, defReset: 0 },
  };

  const AUTO_ACTIONS = {
    turn_on_timer: 'Включить на время (таймер)',
    hold_on: 'Держать включённым, пока условие верно',
    blink_3: 'Поморгать светом 3 раза (оповещение)',
    turn_on: 'Включить выход',
    turn_off: 'Выключить выход',
    dimmer_set: 'Задать яркость диммера (%)',
    run_scene: 'Запустить сцену (Кино, Ночь и т.д.)',
    curtain_open: 'Открыть штору',
    curtain_close: 'Закрыть штору',
  };

  function renderMotion() {
    // Показываем либо таблицу движения, либо карточки выбранной категории
    document.getElementById('sub-motion').classList.toggle('hidden', activeAutoCategory !== 'motion');
    document.getElementById('sub-autorules').classList.toggle('hidden', activeAutoCategory === 'motion');

    const tbody = document.getElementById('motionTableBody');
    tbody.innerHTML = '';
    (config.motionRules || []).forEach((m, idx) => {
      const rt = (runtimeState.motion || {})[m.id] || {};
      const tr = document.createElement('tr');
      const sensOpts = buildSensorOptions('motion', m.sensorTopic);
      const outOpts = '<option value="">-- выберите свет --</option>' + (config.outputs || []).map((o) => `<option value="${escapeHtml(o.topic)}" ${m.targetTopic === o.topic ? 'selected' : ''}>${escapeHtml(o.name || o.topic)}</option>`).join('');
      const stText = rt.active ? `<span style="color:#1a7f37;font-weight:700;">Активно (${escapeHtml(rt.lastTrigger)})</span>` : 'Ожидание';

      tr.innerHTML = `
        <td><input class="m-name" value="${escapeHtml(m.name || '')}" /></td>
        <td><select class="m-sens">${sensOpts}</select></td>
        <td><input class="m-thr" type="number" value="${Number(m.threshold || 1)}" style="width:62px;" /></td>
        <td><select class="m-tgt">${outOpts}</select></td>
        <td><input class="m-day" type="number" value="${Number(m.dayLevel || 100)}" style="width:60px;" /></td>
        <td><input class="m-night" type="number" value="${Number(m.nightLevel || 20)}" style="width:60px;" /></td>
        <td><input class="m-sec" type="number" value="${Number(m.timeoutSec || 60)}" style="width:66px;" /></td>
        <td>
          <div class="opts-cell">
            <label><input type="checkbox" class="m-dim" ${m.isDimmer ? 'checked' : ''} /> Диммер</label>
            <label><input type="checkbox" class="m-onlyn" ${m.onlyNight ? 'checked' : ''} /> Только ночью</label>
            <label><input type="checkbox" class="m-man" ${m.respectManual !== false ? 'checked' : ''} /> Ручной приоритет</label>
          </div>
        </td>
        <td>${stText}</td>
        <td><button class="btn btn-sm btn-danger-outline btn-del">Удалить</button></td>
      `;
      tr.querySelector('.m-name').onchange = (e) => { m.name = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.m-sens').onchange = (e) => { m.sensorTopic = e.target.value; scheduleApply(); };
      tr.querySelector('.m-thr').onchange = (e) => { m.threshold = Number(e.target.value || 1); scheduleApply(); };
      tr.querySelector('.m-tgt').onchange = (e) => { m.targetTopic = e.target.value; scheduleApply(); };
      tr.querySelector('.m-day').onchange = (e) => { m.dayLevel = Number(e.target.value || 100); scheduleApply(); };
      tr.querySelector('.m-night').onchange = (e) => { m.nightLevel = Number(e.target.value || 20); scheduleApply(); };
      tr.querySelector('.m-sec').onchange = (e) => { m.timeoutSec = Number(e.target.value || 60); scheduleApply(); };
      tr.querySelector('.m-dim').onchange = (e) => { m.isDimmer = e.target.checked; scheduleApply(); };
      tr.querySelector('.m-onlyn').onchange = (e) => { m.onlyNight = e.target.checked; scheduleApply(); };
      tr.querySelector('.m-man').onchange = (e) => { m.respectManual = e.target.checked; scheduleApply(); };
      tr.querySelector('.btn-del').onclick = () => { config.motionRules.splice(idx, 1); scheduleApply(); renderMotion(); };
      tbody.appendChild(tr);
    });

    renderAutoRules();
  }

  function renderAutoRules() {
    const box = document.getElementById('autoRulesContainer');
    if (!box) return;
    box.innerHTML = '';
    const list = (config.autoRules || []).filter((r) => (r.category || 'custom') === activeAutoCategory);
    if (!list.length) {
      box.innerHTML = '<div class="empty-state">В этой категории правил пока нет. Нажмите "+ Новое правило".</div>';
      return;
    }

    list.forEach((r) => {
      const rt = (runtimeState.autoRules || {})[r.id] || {};
      const card = document.createElement('div');
      card.className = 'rule-card';

      const kindOpts = Object.keys(TRIGGER_KINDS).map((k) => `<option value="${k}" ${r.triggerKind === k ? 'selected' : ''}>${TRIGGER_KINDS[k].label}</option>`).join('');
      const sensOpts = buildSensorOptions(r.triggerKind || 'any', r.sensorTopic);
      const actOpts = Object.keys(AUTO_ACTIONS).map((k) => `<option value="${k}" ${r.action === k ? 'selected' : ''}>${AUTO_ACTIONS[k]}</option>`).join('');

      let tgtOpts = '<option value="">-- выберите цель --</option>';
      if (r.action === 'run_scene') {
        tgtOpts += (config.scenes || []).map((s) => `<option value="${escapeHtml(s.id)}" ${r.target === s.id ? 'selected' : ''}>[Сцена] ${escapeHtml(s.name)}</option>`).join('');
      } else if (r.action === 'curtain_open' || r.action === 'curtain_close') {
        tgtOpts += (config.curtains || []).map((c) => `<option value="${escapeHtml(c.id)}" ${r.target === c.id ? 'selected' : ''}>[Штора] ${escapeHtml(c.name)}</option>`).join('');
      } else {
        tgtOpts += (config.outputs || []).map((o) => `<option value="${escapeHtml(o.topic)}" ${r.target === o.topic ? 'selected' : ''}>${escapeHtml(o.name || o.topic)} [${escapeHtml(o.topic)}]</option>`).join('');
      }

      const statusBadge = rt.active
        ? `<span class="mini-tag ok">Сработало (${escapeHtml(rt.lastTrigger)})</span>`
        : rt.lastValue != null
        ? `<span class="mini-tag">Значение: ${rt.lastValue}</span>`
        : '<span class="mini-tag">Ожидание</span>';

      card.innerHTML = `
        <div class="rule-card-head">
          <div style="display:flex;align-items:center;gap:10px;flex:1;">
            <label style="display:inline-flex;align-items:center;gap:5px;font-weight:700;cursor:pointer;">
              <input type="checkbox" class="ar-en" ${r.enabled ? 'checked' : ''} /> Вкл
            </label>
            <input class="frame-title-input ar-name" value="${escapeHtml(r.name || '')}" style="width:320px;" />
            ${statusBadge}
          </div>
          <button class="btn btn-sm btn-danger-outline ar-del">Удалить</button>
        </div>
        <div class="rule-grid">
          <div class="field"><label>1. Событие (на что реагировать)</label><select class="ar-kind">${kindOpts}</select></div>
          <div class="field"><label>2. Датчик (из вашего WB)</label><select class="ar-sens">${sensOpts}</select></div>
          <div class="field"><label>3. Условие и порог</label>
            <div style="display:flex;gap:4px;">
              <select class="ar-op" style="width:65px;">
                <option value=">=" ${r.operator === '>=' ? 'selected' : ''}>&gt;=</option>
                <option value="<=" ${r.operator === '<=' ? 'selected' : ''}>&lt;=</option>
                <option value="==" ${r.operator === '==' ? 'selected' : ''}>==</option>
              </select>
              <input class="ar-thr" type="number" step="0.5" value="${Number(r.threshold ?? 0)}" />
            </div>
          </div>
          <div class="field"><label>Сброс (норма)</label><input class="ar-rst" type="number" step="0.5" value="${r.resetValue ?? ''}" placeholder="гистерезис" /></div>
          <div class="field"><label>4. Что сделать</label><select class="ar-act">${actOpts}</select></div>
          <div class="field"><label>5. На каком устройстве</label><select class="ar-tgt">${tgtOpts}</select></div>
          <div class="field"><label>Таймер (сек) / Ночь</label>
            <div style="display:flex;gap:8px;align-items:center;">
              <input class="ar-sec" type="number" value="${Number(r.timeoutSec || 0)}" style="width:76px;" title="Таймер автовыключения в секундах" />
              <label style="font-size:11px;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;"><input type="checkbox" class="ar-night" ${r.onlyNight ? 'checked' : ''} /> Только ночью</label>
            </div>
          </div>
        </div>
      `;

      card.querySelector('.ar-en').onchange = (e) => { r.enabled = e.target.checked; scheduleApply(); };
      card.querySelector('.ar-name').onchange = (e) => { r.name = e.target.value.trim(); scheduleApply(); };
      card.querySelector('.ar-kind').onchange = (e) => {
        r.triggerKind = e.target.value;
        const meta = TRIGGER_KINDS[r.triggerKind];
        if (meta) { r.threshold = meta.defThresh; r.resetValue = meta.defReset; }
        r.sensorTopic = '';
        scheduleApply();
        renderAutoRules();
      };
      card.querySelector('.ar-sens').onchange = (e) => { r.sensorTopic = e.target.value; scheduleApply(); };
      card.querySelector('.ar-op').onchange = (e) => { r.operator = e.target.value; scheduleApply(); };
      card.querySelector('.ar-thr').onchange = (e) => { r.threshold = Number(e.target.value || 0); scheduleApply(); };
      card.querySelector('.ar-rst').onchange = (e) => { r.resetValue = e.target.value === '' ? '' : Number(e.target.value); scheduleApply(); };
      card.querySelector('.ar-act').onchange = (e) => { r.action = e.target.value; r.target = ''; scheduleApply(); renderAutoRules(); };
      card.querySelector('.ar-tgt').onchange = (e) => { r.target = e.target.value; scheduleApply(); };
      card.querySelector('.ar-sec').onchange = (e) => { r.timeoutSec = Number(e.target.value || 0); scheduleApply(); };
      card.querySelector('.ar-night').onchange = (e) => { r.onlyNight = e.target.checked; scheduleApply(); };
      card.querySelector('.ar-del').onclick = () => {
        config.autoRules = (config.autoRules || []).filter((x) => x.id !== r.id);
        scheduleApply();
        renderAutoRules();
      };
      box.appendChild(card);
    });
  }

  // ============================================================================
  // Вкладка 5: Шторы
  // ============================================================================

  function renderCurtains() {
    const tbody = document.getElementById('curtainsTableBody');
    tbody.innerHTML = '';
    (config.curtains || []).forEach((c, idx) => {
      const tr = document.createElement('tr');
      const rOpts = ['<option value="">Не задано</option>'].concat(
        (config.rooms || []).map((r) => `<option value="${r.id}" ${c.roomId === r.id ? 'selected' : ''}>${escapeHtml(r.name)}</option>`)
      ).join('');
      const rt = (runtimeState.curtains || {})[c.id] || { state: 'stopped', position: 0 };
      tr.innerHTML = `
        <td><input class="c-name" value="${escapeHtml(c.name || '')}" /></td>
        <td><select class="c-room">${rOpts}</select></td>
        <td><input class="c-open" value="${escapeHtml(c.openTopic || '')}" list="outputsDatalist" /></td>
        <td><input class="c-close" value="${escapeHtml(c.closeTopic || '')}" list="outputsDatalist" /></td>
        <td><input class="c-sec" type="number" value="${Number(c.travelSec || 18)}" style="width:70px;" /></td>
        <td>
          <div style="display:flex;gap:4px;align-items:center;">
            <button class="btn btn-sm btn-outline btn-c-open">Откр</button>
            <button class="btn btn-sm btn-outline btn-c-stop">Стоп</button>
            <button class="btn btn-sm btn-outline btn-c-close">Закр</button>
            <span class="muted">${rt.position}%</span>
          </div>
        </td>
        <td><button class="btn btn-sm btn-danger-outline btn-del">Удалить</button></td>
      `;
      tr.querySelector('.c-name').onchange = (e) => { c.name = e.target.value.trim(); scheduleApply(); populateSelects(); };
      tr.querySelector('.c-room').onchange = (e) => { c.roomId = e.target.value; scheduleApply(); };
      tr.querySelector('.c-open').onchange = (e) => { c.openTopic = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.c-close').onchange = (e) => { c.closeTopic = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.c-sec').onchange = (e) => { c.travelSec = Number(e.target.value || 18); scheduleApply(); };
      tr.querySelector('.btn-c-open').onclick = () => sendCurtainCmd(c.id, 'open');
      tr.querySelector('.btn-c-stop').onclick = () => sendCurtainCmd(c.id, 'stop');
      tr.querySelector('.btn-c-close').onclick = () => sendCurtainCmd(c.id, 'close');
      tr.querySelector('.btn-del').onclick = () => { config.curtains.splice(idx, 1); scheduleApply(); renderCurtains(); populateSelects(); };
      tbody.appendChild(tr);
    });
  }

  async function sendCurtainCmd(id, cmd) {
    await fetch('api/curtain/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, cmd }),
    });
  }

  // ============================================================================
  // Вкладка 4: Тёплый пол
  // ============================================================================

  function renderHeating() {
    const tbody = document.getElementById('heatingTableBody');
    tbody.innerHTML = '';
    (config.heating || []).forEach((h, idx) => {
      const tr = document.createElement('tr');
      const rt = (runtimeState.heating || {})[h.id] || {};
      const statusText = rt.sensorError
        ? '<span style="color:#cf222e;font-weight:700;">Ошибка датчика</span>'
        : rt.overheat
        ? '<span style="color:#b35900;font-weight:700;">Перегрев (выкл)</span>'
        : rt.currentTemp != null
        ? `${rt.currentTemp.toFixed(1)} C (${rt.isHeating ? 'Греет' : 'Ждёт'})`
        : 'Нет данных';

      tr.innerHTML = `
        <td><input class="h-name" value="${escapeHtml(h.name || '')}" /></td>
        <td><select class="h-sens">${buildSensorOptions('temperature', h.sensorTopic)}</select></td>
        <td><input class="h-rel" value="${escapeHtml(h.relayTopic || '')}" list="outputsDatalist" /></td>
        <td><input class="h-tgt" type="number" step="0.5" value="${Number(h.targetTemp || 24)}" style="width:70px;" /></td>
        <td><input class="h-hyst" type="number" step="0.1" value="${Number(h.hysteresis || 0.5)}" style="width:65px;" /></td>
        <td><input class="h-max" type="number" step="0.5" value="${Number(h.maxTemp || 31)}" style="width:65px;" /></td>
        <td>${statusText}</td>
        <td><button class="btn btn-sm btn-danger-outline btn-del">Удалить</button></td>
      `;
      tr.querySelector('.h-name').onchange = (e) => { h.name = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.h-sens').onchange = (e) => { h.sensorTopic = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.h-rel').onchange = (e) => { h.relayTopic = e.target.value.trim(); scheduleApply(); };
      tr.querySelector('.h-tgt').onchange = (e) => { h.targetTemp = Number(e.target.value || 24); scheduleApply(); };
      tr.querySelector('.h-hyst').onchange = (e) => { h.hysteresis = Number(e.target.value || 0.5); scheduleApply(); };
      tr.querySelector('.h-max').onchange = (e) => { h.maxTemp = Number(e.target.value || 31); scheduleApply(); };
      tr.querySelector('.btn-del').onclick = () => { config.heating.splice(idx, 1); scheduleApply(); renderHeating(); };
      tbody.appendChild(tr);
    });
  }

  // ============================================================================
  // Вкладка 5: Паспорт PDF
  // ============================================================================

  function renderPassport() {
    const box = document.getElementById('passportContent');
    const conflicts = [];
    let html = `<div style="margin-bottom:14px;"><h2 style="margin:0 0 4px 0;">Схема распределения выключателей: ${escapeHtml(config.name)}</h2><div class="muted">Дата: ${new Date().toLocaleDateString('ru-RU')} | Помещений: ${(config.rooms || []).length}</div></div>`;

    (config.rooms || []).forEach((room) => {
      html += `<div class="passport-room"><h3>Помещение: ${escapeHtml(room.name)}</h3>`;
      room.frames.forEach((frame) => {
        html += `<div class="passport-frame-title">${escapeHtml(frame.title)} (${frame.rows}x${frame.cols})</div><div class="wall-frame">`;
        frame.grid.forEach((row, r) => {
          html += '<div class="wall-row">';
          row.forEach((post, c) => {
            html += `<div class="wall-post"><div class="post-header"><span>Р${r + 1}-П${c + 1}</span><span>${POST_TYPES.find((x) => x.value === post.type)?.label || ''}</span></div>`;
            if (!post.keys.length) {
              html += `<div class="post-non-switch">${POST_TYPES.find((x) => x.value === post.type)?.label || 'Пусто'}</div>`;
            } else {
              html += '<div class="post-keys">';
              post.keys.forEach((key, ki) => {
                const outInfo = getOutputInfo(key.shortTarget);
                const title = key.label || (outInfo ? outInfo.name : '') || `Кл ${ki + 1}`;
                if (hasConflict(key)) {
                  conflicts.push({ room: room.name, frame: frame.title, pos: `Р${r + 1}-П${c + 1}-К${ki + 1}`, label: title, input: key.input, was: key.currentOutput, will: key.shortTarget });
                }
                html += `<div class="switch-key ${hasConflict(key) ? 'conflict' : key.input ? 'configured' : ''}"><div class="key-title">${escapeHtml(title)}</div><div style="font-size:10px;color:#334155;">${escapeHtml(ACTION_LABELS[key.shortAction] || '')}</div><div class="key-meta">Вх: ${escapeHtml(key.input || 'нет')}<br/>Вых: ${escapeHtml(key.shortTarget || 'нет')}</div></div>`;
              });
              html += '</div>';
            }
            html += '</div>';
          });
          html += '</div>';
        });
        html += '</div>';
      });
      html += '</div>';
    });

    if (conflicts.length) {
      html += `<div class="passport-room"><h3>Ведомость переназначения каналов</h3><table class="data-table"><thead><tr><th>Помещение / Блок</th><th>Позиция</th><th>Вход</th><th>Прежняя привязка</th><th>Новая привязка</th></tr></thead><tbody>${conflicts
        .map((cf) => `<tr><td>${escapeHtml(cf.room)} / ${escapeHtml(cf.frame)}</td><td>${escapeHtml(cf.pos)}</td><td><code>${escapeHtml(cf.input)}</code></td><td style="color:#b35900;"><code>${escapeHtml(cf.was)}</code></td><td style="color:#1a7f37;font-weight:700;"><code>${escapeHtml(cf.will)}</code></td></tr>`)
        .join('')}</tbody></table></div>`;
    }
    box.innerHTML = html;
  }

  // ============================================================================
  // Вкладка 6: Контроллер, RPC и журнал
  // ============================================================================

  function renderSystem() {
    document.getElementById('liveLogBox').textContent = (runtimeState.logs || []).slice().reverse().join('\n') || 'Событий пока нет.';
    const box = document.getElementById('matrixChecklist');
    const items = [];
    (config.rooms || []).forEach((room) => {
      room.frames.forEach((frame) => {
        frame.grid.forEach((row, r) => {
          row.forEach((post, c) => {
            post.keys.forEach((key, ki) => {
              if (hasConflict(key)) {
                items.push({
                  title: `Отключить прежнюю привязку входа ${key.input}`,
                  text: `${room.name}, ${frame.title} (Р${r + 1}-П${c + 1}-К${ki + 1}): прежний выход ${key.currentOutput}, новый выход ${key.shortTarget}.`,
                });
              }
            });
          });
        });
      });
    });
    box.innerHTML = items.length
      ? items.map((it) => `<div class="check-item warn"><h4>${escapeHtml(it.title)}</h4><p>${escapeHtml(it.text)}</p></div>`).join('')
      : '<div class="empty-state">Конфликтов не зафиксировано.</div>';
    loadBackupsList();
    loadSerialPorts();
    loadUserTemplates();
  }

  let cachedPorts = [];
  async function loadSerialPorts() {
    try {
      const data = await (await fetch('api/tools/ports')).json();
      cachedPorts = data.ports || [];
      const html = cachedPorts.map((p) => `<option value="${escapeHtml(p.id)}" data-baud="${p.baud}">${escapeHtml(p.label)}</option>`).join('');
      ['adoptPort', 'rpcPort'].forEach((id) => {
        const sel = document.getElementById(id);
        if (!sel) return;
        const cur = sel.value;
        sel.innerHTML = html;
        if (cur && cachedPorts.some((p) => p.id === cur)) sel.value = cur;
      });
    } catch (_) {}
  }

  async function loadUserTemplates() {
    const box = document.getElementById('templatesList');
    if (!box) return;
    try {
      const data = await (await fetch('api/tools/templates')).json();
      const items = data.items || [];
      if (!items.length) {
        box.innerHTML = `<div class="empty-state">Своих шаблонов пока нет. Папка: ${escapeHtml(data.dir || '')}</div>`;
        return;
      }
      box.innerHTML = items
        .map(
          (t) => `
          <div class="check-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <h4 style="margin:0;">${escapeHtml(t.filename)}</h4>
              <p style="margin:2px 0 0 0;">Тип: ${escapeHtml(t.deviceType || 'не указан')} | ${(t.size / 1024).toFixed(1)} КБ</p>
            </div>
            <button class="btn btn-sm btn-danger-outline btn-del-tpl" data-fn="${escapeHtml(t.filename)}">Удалить</button>
          </div>`
        )
        .join('');
      box.querySelectorAll('.btn-del-tpl').forEach((btn) => {
        btn.onclick = async () => {
          if (!confirm(`Удалить пользовательский шаблон "${btn.dataset.fn}"?`)) return;
          await fetch('api/tools/template_delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: btn.dataset.fn }),
          });
          loadUserTemplates();
        };
      });
    } catch (_) {}
  }

  async function loadBackupsList() {
    const box = document.getElementById('backupsList');
    if (!box) return;
    try {
      const data = await (await fetch('api/tools/backups')).json();
      const items = data.items || [];
      if (!items.length) {
        box.innerHTML = `<div class="empty-state">Снимков пока нет. Папка хранения: ${escapeHtml(data.dir || '')}</div>`;
        return;
      }
      box.innerHTML = items
        .map(
          (b) => `
          <div class="check-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <div>
              <h4 style="margin:0;">${escapeHtml(b.filename)}</h4>
              <p style="margin:2px 0 0 0;">${escapeHtml(b.mtime)} | ${(b.size / 1024).toFixed(1)} КБ</p>
            </div>
            <button class="btn btn-sm btn-outline btn-restore-bk" data-fn="${escapeHtml(b.filename)}">Восстановить</button>
          </div>`
        )
        .join('');
      box.querySelectorAll('.btn-restore-bk').forEach((btn) => {
        btn.onclick = async () => {
          const fn = btn.dataset.fn;
          if (!confirm(`Восстановить снимок "${fn}" (включая wb-mqtt-serial.conf)?`)) return;
          const res = await (await fetch('api/tools/backup_restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: fn }),
          })).json();
          if (res.ok) {
            alert('Восстановлено: ' + (res.restored || []).join(', '));
            location.reload();
          } else {
            alert('Ошибка восстановления: ' + (res.error || 'неизвестно'));
          }
        };
      });
    } catch (_) {}
  }

  // ============================================================================
  // Живой захват, SSE и Демо-стенд
  // ============================================================================

  function startCapture() {
    if (!getSelectedKey()) return;
    captureListening = true;
    const b = document.getElementById('btnCaptureInput');
    b.classList.add('listening');
    b.textContent = 'Нажмите клавишу на стене...';
  }

  function stopCapture() {
    captureListening = false;
    const b = document.getElementById('btnCaptureInput');
    if (b) { b.classList.remove('listening'); b.textContent = 'Определить вход'; }
  }

  function handleLiveEvent(ev) {
    // Показываем в верхней ленте только реальные входы и выходы (чтобы датчики напряжения не перебивали)
    if (ev.role === 'input' || ev.role === 'output') {
      const roleRu = ev.role === 'input' ? 'ВХОД' : 'ВЫХОД';
      document.getElementById('tickerText').textContent = `${new Date().toLocaleTimeString('ru-RU')} | [${roleRu}] ${ev.topic} = ${ev.value}`;
    }
    if (ev.role === 'input') {
      const base = ev.topic.replace(/\s+(Single|Double|Long|Shortlong)\s+Press\s+Counter$/i, '');
      discoveredInputs.add(base);
      const mIn = document.getElementById('monLastIn');
      if (mIn) mIn.textContent = `${base} (${ev.value})`;
      if (captureListening && selectedKeyRef) {
        const key = getSelectedKey();
        if (key) {
          key.input = base;
          lastCaptureTime = Date.now();
          lastCapturedKeyRef = { ...selectedKeyRef };
          stopCapture();
          scheduleApply();
          renderFrames();
          renderKeyEditor();
        }
      }
    } else if (ev.role === 'output') {
      const mOut = document.getElementById('monLastOut');
      if (mOut) mOut.textContent = `${ev.topic} (${ev.value})`;
      if (lastCapturedKeyRef && Date.now() - lastCaptureTime < 2200) {
        const prev = selectedKeyRef;
        selectedKeyRef = lastCapturedKeyRef;
        const key = getSelectedKey();
        if (key) {
          key.currentOutput = ev.topic;
          scheduleApply();
          renderFrames();
          renderKeyEditor();
        }
        selectedKeyRef = prev;
        lastCapturedKeyRef = null;
      }
    }
  }

  function initSse() {
    const es = new EventSource('api/events');
    es.addEventListener('mqtt_status', (e) => {
      const st = JSON.parse(e.data);
      const badge = document.getElementById('mqttBadge');
      badge.className = 'status-badge ' + (st.state === 'connected' ? 'status-ok' : st.state === 'connecting' ? 'status-warn' : st.state === 'error' ? 'status-err' : 'status-off');
      badge.textContent = st.message || st.state;
      if (st.state === 'connected') setTimeout(refreshDevicesFromWb, 1200);
    });
    es.addEventListener('wb_event', (e) => handleLiveEvent(JSON.parse(e.data)));
    es.addEventListener('log', (e) => {
      const d = JSON.parse(e.data);
      runtimeState.logs.push(d.line);
      if (runtimeState.logs.length > 80) runtimeState.logs.shift();
      if (document.getElementById('tab-system').classList.contains('active')) renderSystem();
    });
  }

  async function refreshDevicesFromWb() {
    try {
      const resp = await fetch('api/devices');
      const data = await resp.json();
      let added = 0;
      const freshSensors = [];
      (data.devices || []).forEach((dev) => {
        if (dev.id.startsWith('mc_')) return;
        dev.controls.forEach((ctrl) => {
          if (ctrl.role === 'system') return;
          const topic = `${dev.id}/${ctrl.id}`;
          if (ctrl.role === 'input') {
            const base = topic.replace(/\s+(Single|Double|Long|Shortlong)\s+Press\s+Counter$/i, '');
            discoveredInputs.add(base);
            if (!/Counter$/i.test(ctrl.id)) {
              freshSensors.push({ topic, label: `${dev.title}: ${ctrl.title}`, kind: detectSensorKind(topic, ctrl.type) });
              if (!getOutputInfo(topic)) {
                const isHvd = dev.id.toLowerCase().includes('hvd');
                config.outputs.push({ topic, name: `${dev.title} ${ctrl.title}`, roomId: '', loadType: isHvd ? 'breaker' : 'input', hidden: false });
                added++;
              }
            }
          } else if (ctrl.role === 'sensor') {
            freshSensors.push({ topic, label: `${dev.title}: ${ctrl.title}`, kind: detectSensorKind(topic, ctrl.type) });
            if (!getOutputInfo(topic)) {
              config.outputs.push({ topic, name: `${dev.title} ${ctrl.title}`, roomId: '', loadType: 'sensor', hidden: false });
              added++;
            }
          } else if (ctrl.role === 'output' && !getOutputInfo(topic)) {
            config.outputs.push({ topic, name: `${dev.title} ${ctrl.title}`, roomId: '', loadType: ctrl.type === 'range' ? 'dimmer' : 'light', hidden: false });
            added++;
          }
        });
      });
      if (freshSensors.length > 0) {
        discoveredSensors = freshSensors;
      }
      if (added > 0) { scheduleApply(); renderAll(); }
      else { populateSelects(); renderMotion(); renderHeating(); }
    } catch (_) {}
  }

  function renderDemoBar() {
    document.getElementById('demoBar').classList.toggle('hidden', !demoMode);
    if (!demoMode) return;
    const btns = document.getElementById('demoButtons');
    const items = [
      { label: 'Нажать wb-mr6c_12/Input 1 (ошибка: дёргает K2)', topic: 'wb-mr6c_12/Input 1 Single Press Counter', errOut: 'wb-mr6c_12/K2' },
      { label: 'Нажать wb-mr6c_12/Input 2 (дёргает K1)', topic: 'wb-mr6c_12/Input 2 Single Press Counter', errOut: 'wb-mr6c_12/K1' },
      { label: 'Нажать wb-mcm8_20/Input 1', topic: 'wb-mcm8_20/Input 1 Single Press Counter', errOut: null },
      { label: 'Нажать wb-mcm8_20/Input 2', topic: 'wb-mcm8_20/Input 2 Single Press Counter', errOut: null },
      { label: 'Двойное wb-mcm8_20/Input 1', topic: 'wb-mcm8_20/Input 1 Double Press Counter', errOut: null },
      { label: 'Движение в прихожей (MSW = 120)', topic: 'wb-msw-v4_10/Max Motion', val: '120', role: 'sensor' },
      { label: 'Температура пола = 22.0 C', topic: 'wb-m1w2_15/External Sensor 1', val: '22.0', role: 'sensor' },
      { label: 'Температура пола = 32.0 C (перегрев)', topic: 'wb-m1w2_15/External Sensor 1', val: '32.0', role: 'sensor' },
    ];
    btns.innerHTML = '';
    items.forEach((it) => {
      const b = document.createElement('button');
      b.className = 'demo-btn';
      b.textContent = it.label;
      b.onclick = async () => {
        await fetch('api/demo/simulate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topic: it.topic, value: it.val || String(Date.now() % 1000), role: it.role || 'input' }),
        });
        if (it.errOut) {
          setTimeout(() => {
            fetch('api/demo/simulate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ topic: it.errOut, value: '1', role: 'output' }),
            });
          }, 250);
        }
      };
      btns.appendChild(b);
    });
  }

  function renderAll() {
    document.getElementById('projectNameInput').value = config.name || 'Мой объект';
    document.getElementById('chkEngineEnabled').checked = config.engineEnabled !== false;
    if (config.mqtt) {
      document.getElementById('wbHost').value = config.mqtt.host || '127.0.0.1';
      document.getElementById('wbPort').value = config.mqtt.port || 1883;
    }
    renderRooms();
    renderFrames();
    renderKeyEditor();
    renderOutputs();
    renderScenes();
    renderMotion();
    renderCurtains();
    renderHeating();
    populateSelects();
    updateNightUi();
  }

  function updateNightUi() {
    const nm = config.nightMode || {};
    const sel = document.getElementById('selNightMode');
    if (sel) sel.value = nm.manualOverride === true ? 'night' : nm.manualOverride === false ? 'day' : 'auto';
    const badge = document.getElementById('nightBadge');
    if (badge) {
      badge.textContent = runtimeState.isNight ? 'Ночь' : 'День';
      badge.className = 'status-badge ' + (runtimeState.isNight ? 'status-warn' : 'status-ok');
    }
  }

  function bindEvents() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        const t = btn.dataset.tab;
        document.getElementById('tab-' + t).classList.add('active');
        if (t === 'passport') renderPassport();
        if (t === 'system') renderSystem();
        if (t === 'scenes') renderScenes();
        if (t === 'motion') renderMotion();
        if (t === 'curtains') renderCurtains();
        if (t === 'heating') renderHeating();
      };
    });

    document.getElementById('selNightMode').onchange = async (e) => {
      const res = await (await fetch('api/night/set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: e.target.value }),
      })).json();
      runtimeState.isNight = Boolean(res.isNight);
      config.nightMode = config.nightMode || {};
      config.nightMode.manualOverride = e.target.value === 'night' ? true : e.target.value === 'day' ? false : null;
      updateNightUi();
    };
    document.getElementById('nmStart').onchange = (e) => { config.nightMode = config.nightMode || {}; config.nightMode.start = e.target.value; scheduleApply(); };
    document.getElementById('nmEnd').onchange = (e) => { config.nightMode = config.nightMode || {}; config.nightMode.end = e.target.value; scheduleApply(); };
    document.getElementById('btnAddScene').onclick = () => {
      const name = prompt('Название сцены (например: Кино, Вечер, Утро):');
      if (!name || !name.trim()) return;
      const clean = name.trim();
      const exists = (config.scenes || []).some((x) => (x.name || '').trim().toLowerCase() === clean.toLowerCase());
      if (exists) {
        alert(`Сцена "${clean}" уже существует. Выберите другое название.`);
        return;
      }
      config.scenes = config.scenes || [];
      config.scenes.push({ id: uid('scene'), name: clean, roomId: selectedRoomId || '', steps: [] });
      scheduleApply();
      renderScenes();
      populateSelects();
    };
    document.querySelectorAll('#sceneCatTabs .cat-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#sceneCatTabs .cat-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeSceneCategory = btn.dataset.scat;
        renderSceneCatalog();
      };
    });

    document.querySelectorAll('#autoCatTabs .cat-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#autoCatTabs .cat-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeAutoCategory = btn.dataset.cat;
        renderMotion();
      };
    });
    document.getElementById('btnRefreshSensors').onclick = refreshDevicesFromWb;
    document.getElementById('btnAddAutoRule').onclick = () => {
      if (activeAutoCategory === 'motion') {
        activeAutoCategory = 'climate';
        document.querySelectorAll('#autoCatTabs .cat-btn').forEach((b) => b.classList.toggle('active', b.dataset.cat === 'climate'));
      }
      const defKind = activeAutoCategory === 'climate' ? 'co2' : activeAutoCategory === 'security' ? 'sound' : 'any';
      const meta = TRIGGER_KINDS[defKind];
      config.autoRules = config.autoRules || [];
      config.autoRules.push({
        id: uid('ar'),
        category: activeAutoCategory,
        name: 'Новое правило',
        enabled: true,
        triggerKind: defKind,
        sensorTopic: '',
        operator: '>=',
        threshold: meta.defThresh,
        resetValue: meta.defReset,
        action: activeAutoCategory === 'climate' ? 'blink_3' : 'turn_on_timer',
        target: '',
        value: '100',
        nightValue: '20',
        timeoutSec: 60,
        onlyNight: false,
        respectManual: true,
      });
      scheduleApply();
      renderMotion();
    };
    document.getElementById('btnAddMotion').onclick = () => {
      activeAutoCategory = 'motion';
      document.querySelectorAll('#autoCatTabs .cat-btn').forEach((b) => b.classList.toggle('active', b.dataset.cat === 'motion'));
      config.motionRules = config.motionRules || [];
      config.motionRules.push({
        id: uid('mot'), name: 'Новое правило движения', roomId: selectedRoomId || '', enabled: true,
        sensorTopic: '', threshold: 60, targetTopic: '', isDimmer: true,
        dayLevel: 100, nightLevel: 20, timeoutSec: 60, onlyNight: false, respectManual: true,
      });
      scheduleApply();
      renderMotion();
    };

    document.getElementById('projectNameInput').onchange = (e) => { config.name = e.target.value.trim() || 'Мой объект'; scheduleApply(); };
    document.getElementById('chkEngineEnabled').onchange = (e) => { config.engineEnabled = e.target.checked; scheduleApply(true); };
    document.getElementById('btnApplyConfig').onclick = () => { scheduleApply(true); alert('Настройки сохранены и применены в движке контроллера.'); };

    document.getElementById('btnConnect').onclick = async () => {
      demoMode = false;
      renderDemoBar();
      await fetch('api/mqtt/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: document.getElementById('wbHost').value.trim(),
          port: Number(document.getElementById('wbPort').value || 1883),
          username: document.getElementById('wbUser').value.trim(),
          password: document.getElementById('wbPass').value,
        }),
      });
    };

    document.getElementById('btnDemoMode').onclick = async () => {
      demoMode = !demoMode;
      await fetch('api/demo/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: demoMode }),
      });
      renderDemoBar();
    };

    document.getElementById('btnAddRoom').onclick = () => {
      const name = prompt('Название помещения:');
      if (!name || !name.trim()) return;
      const clean = name.trim();
      const exists = (config.rooms || []).some((x) => (x.name || '').trim().toLowerCase() === clean.toLowerCase());
      if (exists) {
        alert(`Помещение "${clean}" уже существует. Укажите другое название (например: "${clean} 2").`);
        return;
      }
      const r = { id: uid('room'), name: clean, frames: [createFrame('Блок у входа', 1, 2)] };
      config.rooms.push(r);
      selectedRoomId = r.id;
      selectedKeyRef = null;
      scheduleApply();
      renderAll();
    };
    document.getElementById('btnRenameRoom').onclick = () => {
      const r = getRoom(selectedRoomId);
      if (!r) return;
      const n = prompt('Новое название:', r.name);
      if (!n || !n.trim()) return;
      const clean = n.trim();
      const exists = (config.rooms || []).some((x) => x.id !== r.id && (x.name || '').trim().toLowerCase() === clean.toLowerCase());
      if (exists) {
        alert(`Помещение "${clean}" уже существует. Выберите другое название.`);
        return;
      }
      r.name = clean;
      scheduleApply();
      renderAll();
    };
    document.getElementById('btnDeleteRoom').onclick = () => {
      const r = getRoom(selectedRoomId);
      if (!r || !confirm(`Удалить помещение "${r.name}"?`)) return;
      config.rooms = config.rooms.filter((x) => x.id !== r.id);
      selectedRoomId = config.rooms[0] ? config.rooms[0].id : null;
      selectedKeyRef = null;
      scheduleApply();
      renderAll();
    };
    document.getElementById('btnAddFrame').onclick = () => {
      const r = getRoom(selectedRoomId);
      if (!r) return;
      const t = prompt('Место установки блока (например: У входа):', 'Блок выключателей');
      if (t) { r.frames.push(createFrame(t.trim(), 1, 3)); scheduleApply(); renderAll(); }
    };

    document.getElementById('btnCaptureInput').onclick = () => { if (captureListening) stopCapture(); else startCapture(); };
    const bindKey = (id, prop) => {
      const el = document.getElementById(id);
      const fn = () => {
        const k = getSelectedKey();
        if (!k) return;
        k[prop] = el.value;
        updateKeyEditorVisibility(k);
        scheduleApply();
        renderFrames();
      };
      el.onchange = fn;
      if (el.tagName === 'INPUT') el.oninput = fn;
    };
    bindKey('keLabel', 'label');
    bindKey('keInput', 'input');
    bindKey('keCurrentOutput', 'currentOutput');
    bindKey('keShortAction', 'shortAction');
    bindKey('keShortTarget', 'shortTarget');
    bindKey('keShortTarget2', 'shortTarget2');
    bindKey('keDoubleAction', 'doubleAction');
    bindKey('keDoubleTarget', 'doubleTarget');
    bindKey('keLongAction', 'longAction');
    bindKey('keLongTarget', 'longTarget');
    bindKey('keNote', 'note');

    document.getElementById('btnTestShort').onclick = () => { const k = getSelectedKey(); if (k && k.shortTarget) blinkOutput(k.shortTarget); };
    document.getElementById('btnSaveKey').onclick = () => {
      scheduleApply(true);
      renderFrames();
      const st = document.getElementById('keySaveStatus');
      if (st) {
        st.textContent = 'Клавиша сохранена и применена на контроллере.';
        st.style.color = '#1a7f37';
        setTimeout(() => { st.textContent = ''; }, 3000);
      }
    };
    document.getElementById('btnClearKey').onclick = () => { const k = getSelectedKey(); if (k) { Object.assign(k, createKey(k.index)); scheduleApply(true); renderFrames(); renderKeyEditor(); } };

    document.querySelectorAll('#devCatTabs .cat-btn').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('#devCatTabs .cat-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeDevCategory = btn.dataset.devcat;
        renderOutputs();
      };
    });
    document.getElementById('fltSearch').oninput = (e) => { devFilterSearch = e.target.value; renderOutputs(); };
    document.getElementById('fltRoom').onchange = (e) => { devFilterRoom = e.target.value; renderOutputs(); };
    document.getElementById('fltLoadType').onchange = (e) => { devFilterType = e.target.value; renderOutputs(); };

    document.getElementById('btnResetClean').onclick = async () => {
      if (!confirm('Очистить все комнаты, выходы и правила и загрузить только реальные устройства с этого контроллера WB?')) return;
      const res = await (await fetch('api/config/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      if (res.config) {
        config = res.config;
        selectedRoomId = null;
        selectedKeyRef = null;
        renderAll();
        await refreshDevicesFromWb();
      }
    };
    document.getElementById('btnRefreshDevices').onclick = refreshDevicesFromWb;
    document.getElementById('btnAddOutput').onclick = () => { config.outputs.push({ topic: 'wb-mr6c_12/K1', name: 'Новый свет', roomId: selectedRoomId || '', loadType: 'light' }); scheduleApply(); renderAll(); };
    document.getElementById('btnAddCurtain').onclick = () => { config.curtains.push({ id: uid('curt'), name: 'Новая штора', roomId: selectedRoomId || '', openTopic: '', closeTopic: '', travelSec: 18 }); scheduleApply(); renderCurtains(); populateSelects(); };
    document.getElementById('btnAddHeating').onclick = () => { config.heating.push({ id: uid('heat'), name: 'Новая зона пола', roomId: selectedRoomId || '', sensorTopic: '', relayTopic: '', enabled: true, targetTemp: 24, hysteresis: 0.5, maxTemp: 31 }); scheduleApply(); renderHeating(); };

    document.getElementById('btnPrintPassport').onclick = () => window.print();
    document.getElementById('btnExportJson').onclick = () => {
      const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'wb_mycontrol_config.json';
      a.click();
    };
    document.getElementById('inputImportJson').onchange = (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => {
        try {
          const parsed = JSON.parse(r.result);
          if (parsed && Array.isArray(parsed.rooms)) {
            config = parsed;
            selectedRoomId = config.rooms[0] ? config.rooms[0].id : null;
            selectedKeyRef = null;
            scheduleApply(true);
            renderAll();
          }
        } catch (err) { alert('Ошибка JSON: ' + err.message); }
      };
      r.readAsText(f);
    };

    document.getElementById('adoptPort').onchange = (e) => {
      const p = cachedPorts.find((x) => x.id === e.target.value);
      if (p && p.baud) document.getElementById('adoptTargetBaud').value = String(p.baud);
    };
    document.getElementById('rpcPort').onchange = (e) => {
      const p = cachedPorts.find((x) => x.id === e.target.value);
      if (p && p.baud) document.getElementById('rpcBaud').value = String(p.baud);
    };
    document.getElementById('inputUploadTemplate').onchange = (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = async () => {
        const res = await (await fetch('api/tools/template_save', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: f.name, content: r.result }),
        })).json();
        if (res.ok) {
          loadUserTemplates();
          alert(`Шаблон "${res.filename}" загружен и wb-mqtt-serial перезапущен.`);
        } else {
          alert('Ошибка загрузки шаблона: ' + (res.error || 'неизвестно'));
        }
      };
      r.readAsText(f);
      e.target.value = '';
    };

    document.getElementById('btnAdoptModule').onclick = async () => {
      const resp = await fetch('api/tools/adopt_module', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          port: document.getElementById('adoptPort').value.trim(),
          currentBaud: Number(document.getElementById('adoptCurBaud').value || 9600),
          currentSlave: Number(document.getElementById('adoptCurSlave').value || 1),
          targetBaud: Number(document.getElementById('adoptTargetBaud').value || 115200),
          newSlave: document.getElementById('adoptNewSlave').value.trim(),
        }),
      });
      const res = await resp.json();
      document.getElementById('adoptResult').textContent = res.ok
        ? 'Команда перевода скорости отправлена в шину! Теперь можно запускать поиск устройств в WB.'
        : 'Команда сформирована, но нет активного MQTT подключения: ' + JSON.stringify(res.steps || res.error);
    };

    document.getElementById('btnReplaceModule').onclick = async () => {
      const oldDevId = document.getElementById('repOldDev').value.trim();
      const newDevId = document.getElementById('repNewDev').value.trim();
      if (!oldDevId || !newDevId) { alert('Укажите старый и новый модуль (например wb-mr6c_12 и wb-mr6c_158).'); return; }
      if (!confirm(`Заменить ${oldDevId} на ${newDevId} во всех настройках и в wb-mqtt-serial.conf?`)) return;
      const res = await (await fetch('api/tools/replace_module', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldDevId, newDevId }),
      })).json();
      document.getElementById('replaceResult').textContent = res.ok
        ? `Готово! Обновлено привязок: ${res.replacedLinks}. ${res.serialMessage}`
        : `Ошибка: ${res.error}`;
      if (res.ok) {
        const fresh = await (await fetch('api/config')).json();
        if (fresh.config) { config = fresh.config; renderAll(); }
        loadBackupsList();
      }
    };

    document.getElementById('btnCreateBackup').onclick = async () => {
      const label = prompt('Короткая пометка для снимка (опционально, латиницей или цифрами):', '') || '';
      const res = await (await fetch('api/tools/backup_create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label }),
      })).json();
      if (res.ok) {
        loadBackupsList();
        alert(`Снимок сохранён: ${res.filename}`);
      }
    };

    document.getElementById('btnFwUpdateAll').onclick = async () => {
      if (!confirm('Запустить фоновое обновление прошивок всех модулей WB (wb-mcu-fw-updater update-all)? Во время обновления модули на шине будут по очереди перезапускаться.')) return;
      const res = await (await fetch('api/tools/fw_update_all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      document.getElementById('toolsResult').textContent = res.ok ? res.message : `Ошибка: ${res.error}`;
    };

    document.getElementById('btnPublishRooms').onclick = async () => {
      const res = await (await fetch('api/tools/publish_rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      document.getElementById('toolsResult').textContent = res.ok
        ? 'Названия выходов по комнатам опубликованы в Wiren Board (устройства mc_room_*).'
        : 'Ошибка публикации.';
    };

    document.getElementById('btnSendRpc').onclick = async () => {
      const resp = await fetch('api/rpc/modbus_write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          port: document.getElementById('rpcPort').value.trim(),
          baudRate: Number(document.getElementById('rpcBaud').value || 9600),
          slaveId: Number(document.getElementById('rpcSlave').value || 1),
          regAddr: Number(document.getElementById('rpcReg').value || 9),
          value: Number(document.getElementById('rpcVal').value || 5),
        }),
      });
      const res = await resp.json();
      document.getElementById('rpcResult').textContent = res.ok
        ? `Отправлено в WB RPC (HEX: ${res.hex}). Смотрите ответ в журнале справа.`
        : `Не отправлено: ${res.error || 'ошибка'} (сформирован HEX: ${res.hex})`;
    };
  }

  async function pollRuntimeState() {
    try {
      const resp = await fetch('api/state');
      runtimeState = await resp.json();
      updateNightUi();
      if (document.getElementById('tab-heating').classList.contains('active')) renderHeating();
      if (document.getElementById('tab-curtains').classList.contains('active')) renderCurtains();
      if (document.getElementById('tab-motion').classList.contains('active')) renderMotion();
      if (document.getElementById('tab-system').classList.contains('active')) renderSystem();
    } catch (_) {}
  }

  async function init() {
    bindEvents();
    initSse();
    try {
      const info = await (await fetch('api/info')).json();
      if (info.ips && info.ips.length) {
        document.getElementById('wifiHint').textContent = `С телефона по Wi-Fi: http://${info.ips[0]}:${info.port}`;
      }
      demoMode = Boolean(info.demoMode);
      renderDemoBar();
    } catch (_) {}

    try {
      const res = await (await fetch('api/config')).json();
      if (res.config) config = res.config;
    } catch (_) {}

    selectedRoomId = config.rooms && config.rooms[0] ? config.rooms[0].id : null;
    renderAll();
    setInterval(pollRuntimeState, 3500);
  }

  init();
})();
