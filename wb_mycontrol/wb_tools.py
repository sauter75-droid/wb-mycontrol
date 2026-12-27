# -*- coding: utf-8 -*-
# Инженерные сервисные инструменты для контроллера Wiren Board (WB6/WB7/WB8):
# 1. Полный снимок (бэкап) и восстановление (/etc/wb-mqtt-serial.conf + config.json + wb-rules)
#    с сохранением на /mnt/data/wb-mycontrol-backups/ (не забивает корень 2 ГБ).
# 2. Перевод нового модуля с заводских 9600 на скорость шины (например 115200)
#    через MQTT RPC (регистр 110) без остановки шины и отключения других устройств.
# 3. Замена сгоревшего модуля: клонирование настроек в /etc/wb-mqtt-serial.conf
#    и автозамена ID во всех рамках, сценах, шторах и правилах.
# 4. Безопасное фоновое обновление прошивок всех модулей (wb-mcu-fw-updater update-all).

import copy
import json
import os
import platform
import shutil
import subprocess
import tarfile
import threading
import time

WB_SERIAL_CONF = "/etc/wb-mqtt-serial.conf"
WB_RULES_DIR = "/etc/wb-rules"
WB_USER_TEMPLATES_DIR = "/etc/wb-mqtt-serial.conf.d/templates"
WB_SYS_TEMPLATES_DIR = "/usr/share/wb-mqtt-serial/templates"


def list_serial_ports():
    """
    Читает все реальные порты контроллера из /etc/wb-mqtt-serial.conf
    (RS-485, модули расширения MOD1..MOD4, Modbus TCP и шлюзы WB-MGE).
    """
    ports = []
    seen = set()

    if os.path.isfile(WB_SERIAL_CONF):
        try:
            with open(WB_SERIAL_CONF, "r", encoding="utf-8") as f:
                sconf = json.load(f)
            for p in sconf.get("ports", []):
                ptype = p.get("port_type", "serial")
                baud = int(p.get("baud_rate") or 9600)
                if ptype == "tcp":
                    addr = p.get("address", "")
                    port_num = p.get("port", 23)
                    pid = f"tcp://{addr}:{port_num}"
                    label = f"TCP/Шлюз {addr}:{port_num} ({len(p.get('devices', []))} устр.)"
                else:
                    pid = p.get("path", "")
                    label = f"{pid} ({baud} бод, {len(p.get('devices', []))} устр.)"
                if pid and pid not in seen:
                    seen.add(pid)
                    ports.append({"id": pid, "type": ptype, "baud": baud, "label": label})
        except Exception:
            pass

    # Дополняем физическими /dev/ttyRS485* и /dev/ttyMOD*, если они есть в системе
    if os.path.isdir("/dev"):
        for fn in sorted(os.listdir("/dev")):
            if fn.startswith(("ttyRS485", "ttyMOD")):
                pid = f"/dev/{fn}"
                if pid not in seen:
                    seen.add(pid)
                    ports.append({"id": pid, "type": "serial", "baud": 9600, "label": f"{pid} (не настроен в serial)"})

    if not ports:
        # Фолбэк для локального теста на Windows ПК
        ports = [
            {"id": "/dev/ttyRS485-1", "type": "serial", "baud": 9600, "label": "/dev/ttyRS485-1 (9600 бод)"},
            {"id": "/dev/ttyRS485-2", "type": "serial", "baud": 115200, "label": "/dev/ttyRS485-2 (115200 бод)"},
        ]
    return ports


def list_user_templates():
    """Возвращает список пользовательских шаблонов из /etc/wb-mqtt-serial.conf.d/templates/."""
    tdir = WB_USER_TEMPLATES_DIR if os.path.isdir("/etc") else os.path.join(os.getcwd(), "data", "templates")
    os.makedirs(tdir, exist_ok=True)
    items = []
    for fn in sorted(os.listdir(tdir)):
        if fn.endswith(".json"):
            full = os.path.join(tdir, fn)
            dev_type = ""
            try:
                with open(full, "r", encoding="utf-8") as f:
                    d = json.load(f)
                dev_type = d.get("device_type", "")
            except Exception:
                dev_type = "(ошибка JSON)"
            items.append({"filename": fn, "deviceType": dev_type, "size": os.path.getsize(full)})
    return {"dir": tdir, "items": items}


def save_user_template(engine, filename, content):
    """Сохраняет свой или доработанный JSON-шаблон устройства (не затирается при обновлениях WB)."""
    tdir = WB_USER_TEMPLATES_DIR if os.path.isdir("/etc") else os.path.join(os.path.dirname(os.path.abspath(engine.config_path)), "templates")
    os.makedirs(tdir, exist_ok=True)
    safe = os.path.basename(filename or "").strip()
    if not safe.endswith(".json"):
        safe += ".json"
    try:
        parsed = json.loads(content)
    except Exception as e:
        return {"ok": False, "error": f"Неверный формат JSON: {e}"}

    full = os.path.join(tdir, safe)
    with open(full, "w", encoding="utf-8") as f:
        json.dump(parsed, f, ensure_ascii=False, indent=2)

    if os.path.isdir("/etc") and shutil.which("systemctl"):
        subprocess.run(["systemctl", "restart", "wb-mqtt-serial"], check=False, timeout=20)
    engine.add_log(f"Сохранён пользовательский шаблон: {safe} (тип: {parsed.get('device_type', 'не указан')})")
    return {"ok": True, "filename": safe, "dir": tdir}


def delete_user_template(engine, filename):
    tdir = WB_USER_TEMPLATES_DIR if os.path.isdir("/etc") else os.path.join(os.path.dirname(os.path.abspath(engine.config_path)), "templates")
    safe = os.path.basename(filename or "")
    full = os.path.join(tdir, safe)
    if os.path.isfile(full):
        os.remove(full)
        if os.path.isdir("/etc") and shutil.which("systemctl"):
            subprocess.run(["systemctl", "restart", "wb-mqtt-serial"], check=False, timeout=20)
        engine.add_log(f"Удалён пользовательский шаблон: {safe}")
        return {"ok": True}
    return {"ok": False, "error": "Файл шаблона не найден"}


def get_backup_dir(config_path):
    """Хранит бэкапы на /mnt/data на контроллере WB (55 ГБ) или в data/backups на ПК."""
    if platform.system().lower() == "linux" and os.path.isdir("/mnt/data"):
        bdir = "/mnt/data/wb-mycontrol-backups"
    else:
        bdir = os.path.join(os.path.dirname(os.path.abspath(config_path)), "backups")
    os.makedirs(bdir, exist_ok=True)
    return bdir


def create_full_backup(engine, label=""):
    """Создаёт полный tar.gz снимок настроек WB MyControl, wb-mqtt-serial.conf и wb-rules."""
    bdir = get_backup_dir(engine.config_path)
    ts = time.strftime("%Y%m%d_%H%M%S")
    safe_label = "".join(ch for ch in (label or "") if ch.isalnum() or ch in ("-", "_"))[:24]
    fname = f"wb_backup_{ts}{('_' + safe_label) if safe_label else ''}.tar.gz"
    fpath = os.path.join(bdir, fname)

    included = []
    with tarfile.open(fpath, "w:gz") as tar:
        if os.path.isfile(engine.config_path):
            tar.add(engine.config_path, arcname="wb-mycontrol-config.json")
            included.append("wb-mycontrol-config.json")
        if os.path.isfile(WB_SERIAL_CONF):
            tar.add(WB_SERIAL_CONF, arcname="wb-mqtt-serial.conf")
            included.append("wb-mqtt-serial.conf")
        if os.path.isdir(WB_RULES_DIR):
            tar.add(WB_RULES_DIR, arcname="wb-rules")
            included.append("wb-rules/")
        if os.path.isdir(WB_USER_TEMPLATES_DIR):
            tar.add(WB_USER_TEMPLATES_DIR, arcname="user-templates")
            included.append("user-templates/")

    engine.add_log(f"Создан полный бэкап: {fname} ({', '.join(included)})")
    return {"ok": True, "filename": fname, "size": os.path.getsize(fpath), "included": included, "dir": bdir}


def list_backups(engine):
    bdir = get_backup_dir(engine.config_path)
    items = []
    for fn in sorted(os.listdir(bdir), reverse=True):
        if fn.endswith(".tar.gz"):
            full = os.path.join(bdir, fn)
            items.append({"filename": fn, "size": os.path.getsize(full), "mtime": time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(full)))})
    return {"dir": bdir, "items": items[:30]}


def restore_full_backup(engine, filename):
    """Восстанавливает настройки из выбранного архива и перезапускает wb-mqtt-serial."""
    bdir = get_backup_dir(engine.config_path)
    safe_name = os.path.basename(filename or "")
    fpath = os.path.join(bdir, safe_name)
    if not os.path.isfile(fpath):
        return {"ok": False, "error": "Файл бэкапа не найден"}

    restored = []
    tmp_dir = os.path.join(bdir, f"_restore_{int(time.time())}")
    os.makedirs(tmp_dir, exist_ok=True)
    try:
        with tarfile.open(fpath, "r:gz") as tar:
            tar.extractall(tmp_dir)

        cfg_src = os.path.join(tmp_dir, "wb-mycontrol-config.json")
        if os.path.isfile(cfg_src):
            with open(cfg_src, "r", encoding="utf-8") as f:
                new_cfg = json.load(f)
            engine.update_config(new_cfg)
            restored.append("wb-mycontrol-config.json")

        ser_src = os.path.join(tmp_dir, "wb-mqtt-serial.conf")
        if os.path.isfile(ser_src) and os.path.isdir("/etc"):
            shutil.copy2(ser_src, WB_SERIAL_CONF)
            restored.append("wb-mqtt-serial.conf")
            subprocess.run(["systemctl", "restart", "wb-mqtt-serial"], check=False, timeout=20)

        engine.add_log(f"Восстановлен бэкап {safe_name}: {', '.join(restored)}")
        return {"ok": True, "restored": restored}
    except Exception as e:
        return {"ok": False, "error": str(e)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def adopt_new_module_baud(engine, port_path, current_slave, target_baud, new_slave=None, current_baud=9600):
    """
    Переводит новый модуль WB с заводской скорости (9600) на скорость рабочей шины (например 115200)
    через MQTT RPC без отключения остальных модулей.
    Стандартные регистры Wiren Board:
    - регистр 110: скорость Modbus / 100 (1152 = 115200, 96 = 9600)
    - регистр 128: Modbus адрес устройства (1..247)
    """
    results = []
    cur_slave = int(current_slave)
    cur_baud = int(current_baud or 9600)
    tgt_baud = int(target_baud or 115200)

    # 1. При желании сначала меняем адрес (на текущей скорости 9600)
    if new_slave is not None and str(new_slave).strip() != "" and int(new_slave) != cur_slave:
        ns = int(new_slave)
        r_addr = engine.write_modbus_register_rpc(port_path, cur_baud, cur_slave, 128, ns)
        results.append({"step": f"Смена адреса {cur_slave} -> {ns} (рег. 128)", **r_addr})
        cur_slave = ns
        time.sleep(0.35)

    # 2. Записываем новую скорость в регистр 110 (значение = скорость / 100)
    baud_reg_val = tgt_baud // 100
    r_baud = engine.write_modbus_register_rpc(port_path, cur_baud, cur_slave, 110, baud_reg_val)
    results.append({"step": f"Перевод скорости {cur_baud} -> {tgt_baud} (рег. 110 = {baud_reg_val})", **r_baud})

    return {"ok": all(x.get("ok") for x in results), "steps": results}


def replace_burned_module(engine, old_dev_id, new_dev_id):
    """
    Заменяет сгоревший модуль (например wb-mr6c_12) на новый (например wb-mr6c_158):
    1. Заменяет все упоминания old_dev_id/ на new_dev_id/ в конфигурации WB MyControl.
    2. Если работает на Linux/WB, клонирует настройки старого slave_id в /etc/wb-mqtt-serial.conf
       на новый slave_id и перезапускает wb-mqtt-serial.
    """
    old_id = (old_dev_id or "").strip()
    new_id = (new_dev_id or "").strip()
    if not old_id or not new_id or old_id == new_id:
        return {"ok": False, "error": "Укажите разные идентификаторы старого и нового модуля"}

    # Сначала делаем автоматический бэкап перед заменой
    create_full_backup(engine, label=f"before_replace_{old_id}")

    # 1. Замена во всей конфигурации WB MyControl
    with engine.lock:
        raw = json.dumps(engine.config, ensure_ascii=False)
        count = raw.count(f"{old_id}/")
        replaced_raw = raw.replace(f"{old_id}/", f"{new_id}/")
        new_cfg = json.loads(replaced_raw)
    engine.update_config(new_cfg)

    serial_msg = "Конфиг wb-mqtt-serial.conf не найден (работа на ПК)."

    # 2. Клонирование настроек в /etc/wb-mqtt-serial.conf (если на контроллере WB)
    if os.path.isfile(WB_SERIAL_CONF):
        try:
            old_slave = old_id.rsplit("_", 1)[-1]
            new_slave = new_id.rsplit("_", 1)[-1]
            with open(WB_SERIAL_CONF, "r", encoding="utf-8") as f:
                sconf = json.load(f)

            cloned = False
            for port in sconf.get("ports", []):
                devs = port.get("devices", [])
                for idx, d in enumerate(devs):
                    if str(d.get("slave_id")) == str(old_slave):
                        # Клонируем все настройки (каналы, маппинг-матрицы, параметры) на новый slave_id
                        new_entry = copy.deepcopy(d)
                        new_entry["slave_id"] = str(new_slave)
                        # Удаляем дубликат нового адреса, если он уже добавился пустым
                        port["devices"] = [x for x in devs if str(x.get("slave_id")) != str(new_slave)]
                        # Заменяем старое устройство новым (или ставим на его место)
                        for j, x in enumerate(port["devices"]):
                            if str(x.get("slave_id")) == str(old_slave):
                                port["devices"][j] = new_entry
                                cloned = True
                                break
                        if cloned:
                            break
                if cloned:
                    break

            if cloned:
                with open(WB_SERIAL_CONF, "w", encoding="utf-8") as f:
                    json.dump(sconf, f, ensure_ascii=False, indent=2)
                subprocess.run(["systemctl", "restart", "wb-mqtt-serial"], check=False, timeout=25)
                serial_msg = f"Настройки адреса {old_slave} скопированы на {new_slave} в wb-mqtt-serial.conf и драйвер перезапущен."
            else:
                serial_msg = f"Адрес {old_slave} не найден в wb-mqtt-serial.conf, но все привязки в WB MyControl обновлены."
        except Exception as e:
            serial_msg = f"Ошибка правки wb-mqtt-serial.conf: {e}"

    engine.add_log(f"Замена модуля {old_id} -> {new_id}: обновлено {count} привязок. {serial_msg}")
    return {"ok": True, "replacedLinks": count, "serialMessage": serial_msg}


_fw_lock = threading.Lock()
_fw_running = False


def start_fw_update_all(engine):
    """Безопасный фоновый запуск wb-mcu-fw-updater update-all на самом контроллере."""
    global _fw_running
    with _fw_lock:
        if _fw_running:
            return {"ok": False, "error": "Обновление прошивок уже выполняется в фоне"}
        if platform.system().lower() != "linux" or not shutil.which("wb-mcu-fw-updater"):
            return {"ok": False, "error": "Утилита wb-mcu-fw-updater доступна только на контроллере Wiren Board"}
        _fw_running = True

    def worker():
        global _fw_running
        try:
            engine.add_log("Запущено фоновое обновление прошивок всех модулей (wb-mcu-fw-updater update-all -y)...")
            proc = subprocess.Popen(
                ["wb-mcu-fw-updater", "update-all", "-y"],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
            for line in proc.stdout:
                clean = line.strip()
                if clean:
                    engine.add_log(f"[FW] {clean[:180]}")
            rc = proc.wait()
            engine.add_log(f"Обновление прошивок завершено (код выхода: {rc}).")
        except Exception as e:
            engine.add_log(f"Ошибка обновления прошивок: {e}")
        finally:
            with _fw_lock:
                _fw_running = False

    threading.Thread(target=worker, daemon=True).start()
    return {"ok": True, "message": "Обновление запущено в фоне. Следите за прогрессом в журнале."}
