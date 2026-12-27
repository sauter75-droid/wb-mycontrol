# -*- coding: utf-8 -*-
# Основной движок автоматизации WB MyControl v1.1.
# Работает непосредственно на контроллере Wiren Board (или локально на ПК в режиме теста).
# Реализует:
# - Выключатели и многорядные рамки (аппаратные счётчики WB и программный детектор WD14/GPIO)
# - Именованные сцены ("Кино", "Тёмная комната", "Ушёл из дома" и любые свои)
# - Автоматику по датчикам движения/присутствия с дневной/ночной яркостью и ручным перехватом
# - Шторы с взаимоблокировкой 2 каналов и расчётом положения
# - Тёплый пол с дневной/ночной уставкой, защитой от перегрева и отвала датчика (#error)
# - Глобальный режим "День / Ночь" по расписанию или вручную
# - Автоматическую публикацию виртуальных устройств в MQTT для Алисы, HomeKit, Sprut.hub и HA

import datetime
import json
import os
import re
import threading
import time
import uuid

from .mqtt_client import SimpleMqttClient, build_modbus_write_single_register


def make_uid(prefix):
    return f"{prefix}_{uuid.uuid4().hex[:7]}"


def create_default_config():
    """Создаёт стартовую конфигурацию со всеми типовыми сценариями объекта."""
    r_living = "room_living"
    r_bed = "room_bed"
    r_hall = "room_hall"

    def mk_key(idx):
        return {
            "id": make_uid("key"),
            "index": idx,
            "label": "",
            "input": "",
            "currentOutput": "",
            "shortAction": "toggle",
            "shortTarget": "",
            "shortTarget2": "",
            "doubleAction": "none",
            "doubleTarget": "",
            "longAction": "none",
            "longTarget": "",
            "note": "",
        }

    def mk_post(ptype):
        cnt = 3 if ptype == "3gang" else 2 if ptype == "2gang" else 1 if ptype == "1gang" else 0
        return {"id": make_uid("post"), "type": ptype, "keys": [mk_key(i) for i in range(cnt)]}

    def mk_frame(title, presets):
        grid = [[mk_post(pt) for pt in row] for row in presets]
        return {"id": make_uid("frame"), "title": title, "rows": len(grid), "cols": len(grid[0]), "grid": grid}

    return {
        "name": "Мой объект Wiren Board",
        "mqtt": {"host": "127.0.0.1", "port": 1883, "username": "", "password": ""},
        "engineEnabled": True,
        "nightMode": {
            "autoSchedule": True,
            "start": "23:00",
            "end": "07:00",
            "manualOverride": None,  # None (по расписанию), True (принудительно ночь), False (день)
        },
        "rooms": [
            {
                "id": r_living,
                "name": "Гостиная",
                "frames": [
                    mk_frame(
                        "Блок у входа (2 ряда по 4 поста)",
                        [
                            ["2gang", "1gang", "1gang", "2gang"],
                            ["1gang", "2gang", "socket", "1gang"],
                        ],
                    )
                ],
            },
            {
                "id": r_bed,
                "name": "Спальня",
                "frames": [mk_frame("У кровати слева", [["2gang", "1gang", "socket"]])],
            },
            {
                "id": r_hall,
                "name": "Прихожая",
                "frames": [mk_frame("У входной двери", [["2gang", "1gang"]])],
            },
        ],
        "outputs": [
            {"topic": "wb-mr6c_12/K1", "name": "Люстра гостиная", "roomId": r_living, "loadType": "light"},
            {"topic": "wb-mr6c_12/K2", "name": "Треки гостиная", "roomId": r_living, "loadType": "light"},
            {"topic": "wb-mr6c_12/K3", "name": "Штора гостиная (открыть)", "roomId": r_living, "loadType": "curtain"},
            {"topic": "wb-mr6c_12/K4", "name": "Штора гостиная (закрыть)", "roomId": r_living, "loadType": "curtain"},
            {"topic": "wb-mr6c_12/K5", "name": "Тёплый пол гостиная", "roomId": r_living, "loadType": "heating"},
            {"topic": "wb-mr6c_12/K6", "name": "Бра спальня", "roomId": r_bed, "loadType": "light"},
            {"topic": "wb-led_30/Channel 1", "name": "Подсветка штор (лента)", "roomId": r_living, "loadType": "dimmer"},
            {"topic": "wb-led_30/Channel 2", "name": "Подсветка прихожей", "roomId": r_hall, "loadType": "dimmer"},
        ],
        "curtains": [
            {
                "id": "curt_living",
                "name": "Штора гостиная",
                "roomId": r_living,
                "openTopic": "wb-mr6c_12/K3",
                "closeTopic": "wb-mr6c_12/K4",
                "travelSec": 18,
            }
        ],
        "heating": [
            {
                "id": "heat_living",
                "name": "Тёплый пол гостиная",
                "roomId": r_living,
                "sensorTopic": "wb-m1w2_15/External Sensor 1",
                "relayTopic": "wb-mr6c_12/K5",
                "enabled": True,
                "targetTemp": 25.0,
                "nightTemp": 22.0,
                "hysteresis": 0.5,
                "maxTemp": 31.0,
            }
        ],
        "scenes": [
            {
                "id": "scene_cinema",
                "name": "Кино",
                "roomId": r_living,
                "steps": [
                    {"type": "output_off", "target": "wb-mr6c_12/K1", "value": "0"},
                    {"type": "output_off", "target": "wb-mr6c_12/K2", "value": "0"},
                    {"type": "dimmer_set", "target": "wb-led_30/Channel 1", "value": "15"},
                    {"type": "curtain_close", "target": "curt_living", "value": ""},
                ],
            },
            {
                "id": "scene_dark_room",
                "name": "Тёмная комната",
                "roomId": r_living,
                "steps": [
                    {"type": "room_off", "target": r_living, "value": ""},
                    {"type": "curtain_close", "target": "curt_living", "value": ""},
                ],
            },
            {
                "id": "scene_away",
                "name": "Ушёл из дома",
                "roomId": "",
                "steps": [
                    {"type": "home_off", "target": "", "value": ""},
                    {"type": "curtain_close", "target": "curt_living", "value": ""},
                ],
            },
        ],
        "motionRules": [
            {
                "id": "mot_hall",
                "name": "Свет прихожая по движению",
                "roomId": r_hall,
                "enabled": True,
                "sensorTopic": "wb-msw-v4_10/Max Motion",
                "threshold": 60,
                "targetTopic": "wb-led_30/Channel 2",
                "isDimmer": True,
                "dayLevel": 100,
                "nightLevel": 20,
                "timeoutSec": 90,
                "onlyNight": False,
                "respectManual": True,
            }
        ],
        "autoRules": [
            {
                "id": "ar_co2_blink",
                "category": "climate",
                "name": "Высокий CO2: предупредить морганием света",
                "enabled": False,
                "triggerKind": "co2",
                "sensorTopic": "wb-msw-v4_10/CO2",
                "operator": ">=",
                "threshold": 1000,
                "resetValue": 850,
                "action": "blink_3",
                "target": "wb-mr6c_12/K1",
                "value": "100",
                "nightValue": "20",
                "timeoutSec": 0,
                "onlyNight": False,
                "respectManual": True,
            },
            {
                "id": "ar_hum_vent",
                "category": "climate",
                "name": "Влажность в ванной: включить вытяжку",
                "enabled": False,
                "triggerKind": "humidity",
                "sensorTopic": "wb-msw-v4_10/Humidity",
                "operator": ">=",
                "threshold": 65,
                "resetValue": 55,
                "action": "hold_on",
                "target": "wb-mr6c_12/K2",
                "value": "1",
                "nightValue": "1",
                "timeoutSec": 0,
                "onlyNight": False,
                "respectManual": False,
            },
            {
                "id": "ar_noise_sec",
                "category": "security",
                "name": "Громкий шум: включить свет (имитация присутствия)",
                "enabled": False,
                "triggerKind": "sound",
                "sensorTopic": "wb-msw-v4_10/Sound Level",
                "operator": ">=",
                "threshold": 65,
                "resetValue": 50,
                "action": "turn_on_timer",
                "target": "wb-mr6c_12/K1",
                "value": "1",
                "nightValue": "1",
                "timeoutSec": 120,
                "onlyNight": True,
                "respectManual": True,
            },
        ],
    }


def classify_control(dev_id, ctrl_id, ctrl_meta):
    """Определяет роль контрола WB: вход, выход, датчик или прочее."""
    lower = f"{dev_id}/{ctrl_id}".lower()
    ctype = (ctrl_meta.get("type") or "").lower()
    readonly = bool(ctrl_meta.get("readonly", False))

    if any(k in lower for k in ("input", "counter", "press", "ext1_in", "ext2_in", "ext3_in")) or (
        dev_id.startswith("wb-gpio") and "in" in ctrl_id.lower()
    ):
        return "input"
    if (
        ctype in ("temperature", "rel_humidity", "illuminance", "concentration", "power", "voltage", "current", "sound_level", "pressure")
        or any(k in lower for k in ("sensor", "motion", "sound", "co2", "voc", "humid", "temp", "illum", "lux", "leak", "water", "door", "window"))
    ):
        return "sensor"
    if not readonly and (
        ctype in ("switch", "range", "rgb")
        or re.match(r"^k\d+$", ctrl_id, re.I)
        or re.match(r"^channel\s*\d+", ctrl_id, re.I)
    ):
        return "output"
    return "other"


def _parse_hhmm(text, default_minutes):
    try:
        h, m = str(text).strip().split(":")
        return int(h) * 60 + int(m)
    except Exception:
        return default_minutes


class AutomationEngine:
    """Центральный движок модуля WB MyControl."""

    def __init__(self, config_path):
        self.config_path = config_path
        self.lock = threading.RLock()
        self.config = self._load_config()
        self.devices = {}
        self.values = {}
        self.errors = {}

        # Оперативное состояние узлов
        self.curtain_runtime = {}
        self.heating_runtime = {}
        self.motion_runtime = {}  # rule_id -> {active, timer, manualLocked, lastTrigger}
        self.auto_runtime = {}  # rule_id -> {active, triggered, timer, lastTrigger, lastValue}
        self.scene_step = {}
        self._btn_state = {}
        self._manual_outputs = set()  # выходы, включённые вручную (для respectManual в движении)

        # Подписчики SSE
        self._event_listeners = []
        self._listeners_lock = threading.Lock()
        self.recent_logs = []

        self.mqtt_status = {"state": "disconnected", "message": "Не подключено"}
        self.demo_mode = False
        self.mqtt = SimpleMqttClient(on_message=self._on_mqtt_message, on_status=self._on_mqtt_status)

        # Фоновый цикл (термостаты и ночной режим каждые 5 секунд)
        self._stop_event = threading.Event()
        self._loop_thread = threading.Thread(target=self._background_loop, daemon=True)
        self._loop_thread.start()

    # ------------------------------------------------------------------------
    # Загрузка и сохранение конфигурации
    # ------------------------------------------------------------------------

    def _load_config(self):
        if os.path.isfile(self.config_path):
            try:
                with open(self.config_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict) and "rooms" in data:
                    # Мягкая миграция со старой версии v1.0 на v1.1
                    data.setdefault("nightMode", {"autoSchedule": True, "start": "23:00", "end": "07:00", "manualOverride": None})
                    data.setdefault("scenes", [])
                    data.setdefault("motionRules", [])
                    data.setdefault("autoRules", [])
                    return data
            except Exception:
                pass
        cfg = create_default_config()
        self._save_config_file(cfg)
        return cfg

    def _save_config_file(self, cfg):
        os.makedirs(os.path.dirname(os.path.abspath(self.config_path)), exist_ok=True)
        tmp = self.config_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.config_path)

    def update_config(self, new_cfg):
        with self.lock:
            self.config = new_cfg
            self.config.setdefault("nightMode", {"autoSchedule": True, "start": "23:00", "end": "07:00", "manualOverride": None})
            self.config.setdefault("scenes", [])
            self.config.setdefault("motionRules", [])
            self.config.setdefault("autoRules", [])
            self._save_config_file(self.config)
        self.publish_all_virtual_devices()
        self.add_log("Конфигурация сохранена и применена движком.")

    def add_log(self, text):
        ts = time.strftime("%H:%M:%S")
        entry = f"{ts} | {text}"
        self.recent_logs.append(entry)
        if len(self.recent_logs) > 100:
            self.recent_logs = self.recent_logs[-100:]
        self._emit_ui_event("log", {"line": entry})

    # ------------------------------------------------------------------------
    # Ночной режим (День / Ночь)
    # ------------------------------------------------------------------------

    def is_night_now(self):
        nm = self.config.get("nightMode") or {}
        override = nm.get("manualOverride")
        if override is True:
            return True
        if override is False:
            return False
        if not nm.get("autoSchedule", True):
            return False
        now = datetime.datetime.now()
        cur_m = now.hour * 60 + now.minute
        start_m = _parse_hhmm(nm.get("start", "23:00"), 23 * 60)
        end_m = _parse_hhmm(nm.get("end", "07:00"), 7 * 60)
        if start_m <= end_m:
            return start_m <= cur_m < end_m
        # Переход через полночь (например 23:00 .. 07:00)
        return cur_m >= start_m or cur_m < end_m

    def set_night_override(self, mode):
        """mode: 'auto' | 'night' | 'day'"""
        with self.lock:
            nm = self.config.setdefault("nightMode", {"autoSchedule": True, "start": "23:00", "end": "07:00", "manualOverride": None})
            if mode == "night":
                nm["manualOverride"] = True
            elif mode == "day":
                nm["manualOverride"] = False
            else:
                nm["manualOverride"] = None
            self._save_config_file(self.config)
        is_n = self.is_night_now()
        if self.mqtt.connected:
            self.mqtt.publish("/devices/mc_system/controls/NightMode", "1" if is_n else "0", retain=True)
        self.add_log(f"Режим День/Ночь переключён: {'НОЧЬ' if is_n else 'ДЕНЬ'} ({mode})")

    # ------------------------------------------------------------------------
    # SSE подписка для браузера
    # ------------------------------------------------------------------------

    def add_listener(self, queue_obj):
        with self._listeners_lock:
            self._event_listeners.append(queue_obj)

    def remove_listener(self, queue_obj):
        with self._listeners_lock:
            if queue_obj in self._event_listeners:
                self._event_listeners.remove(queue_obj)

    def _emit_ui_event(self, ev_type, data):
        with self._listeners_lock:
            listeners = list(self._event_listeners)
        for q in listeners:
            try:
                q.put_nowait((ev_type, data))
            except Exception:
                pass

    # ------------------------------------------------------------------------
    # Подключение к MQTT и публикация виртуальных устройств WB
    # ------------------------------------------------------------------------

    def connect_mqtt(self, host=None, port=None, username="", password=""):
        mcfg = self.config.get("mqtt", {})
        h = host or mcfg.get("host") or "127.0.0.1"
        p = int(port or mcfg.get("port") or 1883)
        u = username if username is not None else mcfg.get("username", "")
        pw = password if password is not None else mcfg.get("password", "")
        with self.lock:
            self.config["mqtt"] = {"host": h, "port": p, "username": u, "password": pw}
            self._save_config_file(self.config)
            self.devices.clear()
        self.mqtt.connect(host=h, port=p, username=u, password=pw)

    def disconnect_mqtt(self):
        self.mqtt.disconnect()
        self._on_mqtt_status("disconnected", "Отключено вручную")

    def _on_mqtt_status(self, state, message):
        self.mqtt_status = {"state": state, "message": message}
        self._emit_ui_event("mqtt_status", self.mqtt_status)
        self.add_log(f"MQTT: {message}")
        if state == "connected":
            threading.Timer(1.0, self.publish_all_virtual_devices).start()

    def publish_all_virtual_devices(self):
        """Публикует виртуальные устройства режима, сцен, штор и тёплого пола в MQTT WB."""
        if not self.mqtt.connected:
            return
        with self.lock:
            curtains = list(self.config.get("curtains", []))
            heating = list(self.config.get("heating", []))
            scenes = list(self.config.get("scenes", []))

        # Системное виртуальное устройство (Ночной режим + кнопки всех сцен)
        sys_controls = [
            {"id": "NightMode", "title": "Ночной режим", "type": "switch", "value": "1" if self.is_night_now() else "0", "order": 1}
        ]
        for idx, sc in enumerate(scenes):
            sys_controls.append({"id": sc["id"], "title": f"Сцена: {sc.get('name', sc['id'])}", "type": "pushbutton", "value": "0", "order": idx + 2})
        self.mqtt.publish_wb_virtual_device("mc_system", "Сцены и режимы", sys_controls)

        # Шторы
        for c in curtains:
            cid = c["id"]
            rt = self.curtain_runtime.get(cid, {"position": 0})
            self.mqtt.publish_wb_virtual_device(
                f"mc_{cid}",
                c.get("name", "Штора"),
                [
                    {"id": "Position", "title": "Положение %", "type": "range", "min": 0, "max": 100, "value": rt.get("position", 0)},
                    {"id": "Open", "title": "Открыть", "type": "pushbutton", "value": "0"},
                    {"id": "Stop", "title": "Стоп", "type": "pushbutton", "value": "0"},
                    {"id": "Close", "title": "Закрыть", "type": "pushbutton", "value": "0"},
                ],
            )

        # Тёплый пол
        for h in heating:
            hid = h["id"]
            rt = self.heating_runtime.get(hid, {"currentTemp": 0.0, "isHeating": False, "sensorError": False})
            self.mqtt.publish_wb_virtual_device(
                f"mc_{hid}",
                h.get("name", "Тёплый пол"),
                [
                    {"id": "Enabled", "title": "Включено", "type": "switch", "value": "1" if h.get("enabled", True) else "0"},
                    {"id": "Target", "title": "Уставка C", "type": "range", "min": 10, "max": 35, "value": h.get("targetTemp", 24)},
                    {"id": "Current", "title": "Текущая C", "type": "temperature", "readonly": True, "value": rt.get("currentTemp", 0)},
                    {"id": "Heating", "title": "Нагрев", "type": "switch", "readonly": True, "value": "1" if rt.get("isHeating") else "0"},
                    {"id": "SensorError", "title": "Ошибка датчика", "type": "alarm", "readonly": True, "value": "1" if rt.get("sensorError") else "0"},
                ],
            )

    # ------------------------------------------------------------------------
    # Обработка входящих сообщений MQTT и событий
    # ------------------------------------------------------------------------

    def _ensure_control(self, dev_id, ctrl_id):
        if dev_id not in self.devices:
            self.devices[dev_id] = {"id": dev_id, "title": dev_id, "controls": {}}
        ctrls = self.devices[dev_id]["controls"]
        if ctrl_id not in ctrls:
            ctrls[ctrl_id] = {"id": ctrl_id, "title": ctrl_id, "type": "value", "readonly": False, "value": ""}
        return ctrls[ctrl_id]

    def _on_mqtt_message(self, topic, value, retain):
        if topic.startswith("/rpc/v1/wb-mqtt-serial/port/Load/wb_mycontrol/reply"):
            self.add_log(f"RPC ответ: {value[:180]}")
            self._emit_ui_event("rpc_reply", {"raw": value})
            return

        parts = topic.split("/")
        if len(parts) < 4 or parts[1] != "devices":
            return
        dev_id = parts[2]

        if parts[3] == "meta" and len(parts) >= 5 and parts[4] == "name":
            if dev_id not in self.devices:
                self.devices[dev_id] = {"id": dev_id, "title": value or dev_id, "controls": {}}
            else:
                self.devices[dev_id]["title"] = value or dev_id
            return

        if parts[3] != "controls" or len(parts) < 5:
            return
        ctrl_id = parts[4]
        full_key = f"{dev_id}/{ctrl_id}"

        # Команды управления нашими виртуальными устройствами из приложений (Алиса / HomeKit / HA)
        if len(parts) == 6 and parts[5] == "on" and dev_id.startswith("mc_") and not retain:
            self._handle_virtual_command(dev_id[3:], ctrl_id, value)
            return

        if len(parts) >= 6 and parts[5] == "meta":
            ctrl = self._ensure_control(dev_id, ctrl_id)
            if len(parts) == 7 and parts[6] == "error":
                self.errors[full_key] = value.strip()
            elif len(parts) == 7 and parts[6] == "type":
                ctrl["type"] = value
            elif len(parts) == 7 and parts[6] == "readonly":
                ctrl["readonly"] = value in ("1", "true")
            elif len(parts) == 7 and parts[6] == "name":
                ctrl["title"] = value or ctrl_id
            elif len(parts) == 6:
                try:
                    meta = json.loads(value)
                    if "type" in meta:
                        ctrl["type"] = meta["type"]
                    if "readonly" in meta:
                        ctrl["readonly"] = bool(meta["readonly"])
                    if "error" in meta:
                        self.errors[full_key] = str(meta["error"] or "").strip()
                    if "title" in meta:
                        t = meta["title"]
                        ctrl["title"] = (t.get("ru") or t.get("en") or ctrl_id) if isinstance(t, dict) else str(t)
                except Exception:
                    pass
            return

        if len(parts) == 5:
            ctrl = self._ensure_control(dev_id, ctrl_id)
            prev = self.values.get(full_key)
            self.values[full_key] = value
            ctrl["value"] = value

            if not retain and prev != value:
                role = classify_control(dev_id, ctrl_id, ctrl)
                self._process_live_event(full_key, value, prev, role)

    def simulate_event(self, topic, value, role="input"):
        prev = self.values.get(topic, "0")
        self.values[topic] = str(value)
        self._process_live_event(topic, str(value), prev, role)

    def _process_live_event(self, topic, value, prev, role):
        self._emit_ui_event(
            "wb_event",
            {"ts": int(time.time() * 1000), "topic": topic, "value": value, "prev": prev, "role": role},
        )
        if not self.config.get("engineEnabled", True):
            return
        if role == "input":
            self._handle_input_change(topic, value)
        # Проверка правил по движению и универсального конструктора правил
        self._check_motion_rules(topic, value)
        self._check_auto_rules(topic, value)

    # ------------------------------------------------------------------------
    # Сцены ("Кино", "Тёмная комната", "Ушёл из дома" и любые свои)
    # ------------------------------------------------------------------------

    def run_scene(self, scene_id):
        scene = next((s for s in self.config.get("scenes", []) if s["id"] == scene_id), None)
        if not scene:
            return False
        self.add_log(f"Запуск сцены: '{scene.get('name', scene_id)}'")

        def worker():
            for step in scene.get("steps", []):
                stype = step.get("type", "")
                tgt = step.get("target", "")
                val = step.get("value", "")
                if stype == "output_on" and tgt:
                    self.set_output(tgt, "1", manual=True)
                elif stype == "output_off" and tgt:
                    self.set_output(tgt, "0", manual=True)
                elif stype == "dimmer_set" and tgt:
                    self.set_output(tgt, str(val or "50"), manual=True)
                elif stype == "curtain_open" and tgt:
                    self.control_curtain(tgt, "open")
                elif stype == "curtain_close" and tgt:
                    self.control_curtain(tgt, "close")
                elif stype == "curtain_stop" and tgt:
                    self.control_curtain(tgt, "stop")
                elif stype == "room_off" and tgt:
                    topics = [
                        o["topic"]
                        for o in self.config.get("outputs", [])
                        if o.get("roomId") == tgt and o.get("loadType") in ("light", "dimmer")
                    ]
                    self._turn_off_cascade(topics)
                elif stype == "home_off":
                    topics = [o["topic"] for o in self.config.get("outputs", []) if o.get("loadType") in ("light", "dimmer")]
                    self._turn_off_cascade(topics)
                elif stype == "night_on":
                    self.set_night_override("night")
                elif stype == "night_off":
                    self.set_night_override("day")
                elif stype == "night_auto":
                    self.set_night_override("auto")
                time.sleep(0.12)

        threading.Thread(target=worker, daemon=True).start()
        return True

    # ------------------------------------------------------------------------
    # Автоматика по датчикам движения/присутствия
    # ------------------------------------------------------------------------

    def _check_motion_rules(self, topic, value):
        with self.lock:
            rules = [r for r in self.config.get("motionRules", []) if r.get("enabled", True) and r.get("sensorTopic") == topic]
        if not rules:
            return

        # Определяем факт движения (для MSW > порога, для дискретного входа == 1/true)
        num_val = 0.0
        try:
            num_val = float(value)
        except Exception:
            num_val = 1.0 if str(value).lower() == "true" else 0.0

        for rule in rules:
            thresh = float(rule.get("threshold") or 1)
            if num_val < thresh:
                continue
            if rule.get("onlyNight") and not self.is_night_now():
                continue

            rid = rule["id"]
            target = rule.get("targetTopic", "")
            if not target:
                continue

            rt = self.motion_runtime.setdefault(rid, {"active": False, "timer": None, "lastTrigger": ""})
            if rule.get("respectManual", True) and target in self._manual_outputs:
                # Свет был включён вручную клавишей, датчик движения не вмешивается
                continue

            level = rule.get("nightLevel", 20) if self.is_night_now() else rule.get("dayLevel", 100)
            if rule.get("isDimmer"):
                self.set_output(target, str(level), manual=False)
            else:
                self.set_output(target, "1", manual=False)

            rt["active"] = True
            rt["lastTrigger"] = time.strftime("%H:%M:%S")
            if rt.get("timer"):
                rt["timer"].cancel()

            timeout_sec = max(5, int(rule.get("timeoutSec") or 60))
            self.add_log(f"Движение '{rule['name']}': включён {target} (таймер {timeout_sec} с)")

            def turn_off_later(r_id=rid, tgt=target, r_name=rule["name"], respect=rule.get("respectManual", True)):
                if respect and tgt in self._manual_outputs:
                    return
                self.set_output(tgt, "0", manual=False)
                st = self.motion_runtime.get(r_id)
                if st:
                    st["active"] = False
                    st["timer"] = None
                self.add_log(f"Движение '{r_name}': таймер истёк, выключен {tgt}")

            t = threading.Timer(timeout_sec, turn_off_later)
            t.daemon = True
            rt["timer"] = t
            t.start()

    # ------------------------------------------------------------------------
    # Универсальный конструктор правил ("ЕСЛИ датчик ... ТО действие ...")
    # Поддерживает движение, шум, CO2, влажность, температуру, освещённость, протечку
    # ------------------------------------------------------------------------

    def _blink_output_times(self, topic, times=3):
        """Моргает указанным светом N раз (удобно для визуального оповещения, например при CO2)."""
        def worker():
            prev = self.values.get(topic, "0")
            for _ in range(times):
                self.set_output(topic, "1", manual=False)
                time.sleep(0.45)
                self.set_output(topic, "0", manual=False)
                time.sleep(0.45)
            # Возвращаем исходное состояние
            if prev not in ("0", "", "false", "False"):
                self.set_output(topic, prev, manual=False)
        threading.Thread(target=worker, daemon=True).start()

    def _check_auto_rules(self, topic, value):
        with self.lock:
            rules = [r for r in self.config.get("autoRules", []) if r.get("enabled", True) and r.get("sensorTopic") == topic]
        if not rules:
            return

        try:
            num_val = float(value)
        except Exception:
            num_val = 1.0 if str(value).lower() == "true" else 0.0

        for rule in rules:
            rid = rule["id"]
            op = rule.get("operator", ">=")
            thresh = float(rule.get("threshold") or 0)
            reset_val = rule.get("resetValue")
            target = rule.get("target", "")
            action = rule.get("action", "turn_on")

            rt = self.auto_runtime.setdefault(rid, {"active": False, "triggered": False, "timer": None, "lastTrigger": "", "lastValue": None})
            rt["lastValue"] = num_val

            matched = (
                (op == ">=" and num_val >= thresh)
                or (op == "<=" and num_val <= thresh)
                or (op == "==" and abs(num_val - thresh) < 0.001)
            )

            # Гистерезис сброса (чтобы не спамило повторно, пока показатель не вернётся в норму)
            if not matched:
                if reset_val is not None and str(reset_val) != "":
                    rv = float(reset_val)
                    should_reset = (op == ">=" and num_val <= rv) or (op == "<=" and num_val >= rv) or (op == "==")
                else:
                    should_reset = True

                if should_reset and rt["triggered"]:
                    rt["triggered"] = False
                    if action == "hold_on" and target:
                        self.set_output(target, "0", manual=False)
                        rt["active"] = False
                        self.add_log(f"Правило '{rule['name']}': показатель в норме ({num_val}), выключен {target}")
                continue

            if rule.get("onlyNight") and not self.is_night_now():
                continue

            # Для разовых действий (моргание, запуск сцены, штора) не повторяем, пока не сбросится
            if action in ("blink_3", "run_scene", "curtain_open", "curtain_close", "turn_on", "turn_off") and rt["triggered"]:
                continue

            if rule.get("respectManual", True) and target in self._manual_outputs and action in ("turn_on_timer", "hold_on"):
                continue

            rt["triggered"] = True
            rt["active"] = True
            rt["lastTrigger"] = time.strftime("%H:%M:%S")
            self.add_log(f"Правило '{rule['name']}': сработало ({num_val} {op} {thresh}) -> {action}")

            if action == "turn_on" and target:
                self.set_output(target, "1", manual=False)
            elif action == "turn_off" and target:
                self.set_output(target, "0", manual=False)
                rt["active"] = False
            elif action == "hold_on" and target:
                self.set_output(target, "1", manual=False)
            elif action == "dimmer_set" and target:
                lvl = rule.get("nightValue", "20") if self.is_night_now() else rule.get("value", "100")
                self.set_output(target, str(lvl), manual=False)
            elif action == "blink_3" and target:
                self._blink_output_times(target, 3)
            elif action == "run_scene" and target:
                self.run_scene(target)
            elif action == "curtain_open" and target:
                self.control_curtain(target, "open")
            elif action == "curtain_close" and target:
                self.control_curtain(target, "close")
            elif action == "turn_on_timer" and target:
                lvl = rule.get("nightValue", "20") if self.is_night_now() else rule.get("value", "1")
                self.set_output(target, str(lvl), manual=False)
                if rt.get("timer"):
                    rt["timer"].cancel()
                tsec = max(5, int(rule.get("timeoutSec") or 60))

                def off_timer(r_id=rid, tgt=target, r_name=rule["name"], respect=rule.get("respectManual", True)):
                    if respect and tgt in self._manual_outputs:
                        return
                    self.set_output(tgt, "0", manual=False)
                    st = self.auto_runtime.get(r_id)
                    if st:
                        st["active"] = False
                        st["triggered"] = False
                        st["timer"] = None
                    self.add_log(f"Правило '{r_name}': таймер истёк, выключен {tgt}")

                t = threading.Timer(tsec, off_timer)
                t.daemon = True
                rt["timer"] = t
                t.start()

    # ------------------------------------------------------------------------
    # Логика выключателей
    # ------------------------------------------------------------------------

    def _iter_all_keys(self):
        with self.lock:
            for room in self.config.get("rooms", []):
                for frame in room.get("frames", []):
                    for row in frame.get("grid", []):
                        for post in row:
                            for key in post.get("keys", []):
                                yield room, frame, key

    def _handle_input_change(self, topic, value):
        m = re.match(r"^(.+?)\s+(Single|Double|Long)\s+Press\s+Counter$", topic, re.I)
        if m:
            base_input = m.group(1)
            press_kind = m.group(2).lower()
            if str(value) not in ("0", "", "false"):
                self._dispatch_button_press(base_input, press_kind)
            return

        has_binding = any(k.get("input") == topic for _, _, k in self._iter_all_keys())
        if not has_binding:
            return

        pressed = str(value) in ("1", "true", "True")
        st = self._btn_state.setdefault(topic, {"count": 0, "short_timer": None, "long_timer": None, "is_long": False})

        if pressed:
            if st["short_timer"]:
                st["short_timer"].cancel()
                st["short_timer"] = None
            st["is_long"] = False

            def on_long():
                st["is_long"] = True
                st["count"] = 0
                self._dispatch_button_press(topic, "long")

            t_long = threading.Timer(0.75, on_long)
            t_long.daemon = True
            st["long_timer"] = t_long
            t_long.start()
        else:
            if st["long_timer"]:
                st["long_timer"].cancel()
                st["long_timer"] = None
            if st["is_long"]:
                st["is_long"] = False
                return
            st["count"] += 1

            def on_short_done():
                cnt = st["count"]
                st["count"] = 0
                if cnt == 1:
                    self._dispatch_button_press(topic, "single")
                elif cnt >= 2:
                    self._dispatch_button_press(topic, "double")

            t_short = threading.Timer(0.32, on_short_done)
            t_short.daemon = True
            st["short_timer"] = t_short
            t_short.start()

    def _dispatch_button_press(self, base_input, press_kind):
        for room, frame, key in self._iter_all_keys():
            if key.get("input") != base_input:
                continue
            if press_kind == "single":
                action = key.get("shortAction", "none")
                t1 = key.get("shortTarget", "")
                t2 = key.get("shortTarget2", "")
            elif press_kind == "double":
                action = key.get("doubleAction", "none")
                t1 = key.get("doubleTarget", "")
                t2 = ""
            else:
                action = key.get("longAction", "none")
                t1 = key.get("longTarget", "")
                t2 = ""

            if action and action != "none":
                self.add_log(f"Кнопка ({press_kind}) {base_input}: {action} [{t1 or room['name']}]")
                self._execute_action(action, t1, t2, room["id"], key["id"])

    def _execute_action(self, action, target1, target2, room_id, key_id):
        if action == "run_scene" and target1:
            self.run_scene(target1)
        elif action == "toggle" and target1:
            cur = self.values.get(target1, "0") not in ("0", "", "false", "False")
            self.set_output(target1, "0" if cur else "1", manual=True)
        elif action == "on" and target1:
            self.set_output(target1, "1", manual=True)
        elif action == "off" and target1:
            self.set_output(target1, "0", manual=True)
        elif action == "dim" and target1:
            try:
                cur = int(float(self.values.get(target1, "0")))
            except Exception:
                cur = 0
            nxt = 20 if cur > 50 else 100
            self.set_output(target1, str(nxt), manual=True)
        elif action == "scene_cycle" and target1 and target2:
            step = (self.scene_step.get(key_id, 0) + 1) % 4
            self.scene_step[key_id] = step
            self.set_output(target1, "1" if step in (1, 3) else "0", manual=True)
            self.set_output(target2, "1" if step in (2, 3) else "0", manual=True)
        elif action in ("curtain_toggle", "curtain_open", "curtain_close"):
            curt = self._find_curtain_by_topic(target1)
            if curt:
                cmd = "toggle" if action == "curtain_toggle" else "open" if action == "curtain_open" else "close"
                self.control_curtain(curt["id"], cmd)
            elif target1:
                self.set_output(target1, "1", manual=True)
        elif action == "room_off":
            topics = [
                o["topic"]
                for o in self.config.get("outputs", [])
                if o.get("roomId") == room_id and o.get("loadType") in ("light", "dimmer")
            ]
            self._turn_off_cascade(topics)
        elif action == "home_off":
            topics = [o["topic"] for o in self.config.get("outputs", []) if o.get("loadType") in ("light", "dimmer")]
            self._turn_off_cascade(topics)

    def _turn_off_cascade(self, topics):
        def worker():
            for t in topics:
                self.set_output(t, "0", manual=True)
                time.sleep(0.15)
        threading.Thread(target=worker, daemon=True).start()

    def set_output(self, topic, value, manual=False):
        if "/" not in topic:
            return False
        dev_id, ctrl_id = topic.split("/", 1)
        val_str = str(value)
        self.values[topic] = val_str

        # Учёт ручного управления для блокировки автовыключения по датчику движения
        if manual:
            if val_str in ("0", "", "false", "False"):
                self._manual_outputs.discard(topic)
            else:
                self._manual_outputs.add(topic)

        if self.mqtt.connected:
            self.mqtt.publish(f"/devices/{dev_id}/controls/{ctrl_id}/on", val_str, retain=False)
            return True
        if self.demo_mode:
            self._emit_ui_event("wb_event", {"ts": int(time.time() * 1000), "topic": topic, "value": val_str, "role": "output"})
            return True
        return False

    # ------------------------------------------------------------------------
    # Шторы с взаимоблокировкой
    # ------------------------------------------------------------------------

    def _find_curtain_by_topic(self, topic):
        for c in self.config.get("curtains", []):
            if c.get("id") == topic or c.get("openTopic") == topic or c.get("closeTopic") == topic:
                return c
        return None

    def control_curtain(self, curt_id, cmd):
        curt = next((c for c in self.config.get("curtains", []) if c["id"] == curt_id), None)
        if not curt:
            return False
        open_t = curt.get("openTopic", "")
        close_t = curt.get("closeTopic", "")
        travel = max(3, int(curt.get("travelSec") or 18))

        rt = self.curtain_runtime.setdefault(curt_id, {"state": "stopped", "lastDir": "close", "position": 0, "timer": None})
        if rt.get("timer"):
            rt["timer"].cancel()
            rt["timer"] = None

        if cmd == "toggle":
            if rt["state"] in ("opening", "closing"):
                cmd = "stop"
            else:
                cmd = "open" if rt["lastDir"] == "close" else "close"

        if open_t:
            self.set_output(open_t, "0")
        if close_t:
            self.set_output(close_t, "0")

        if cmd == "stop":
            rt["state"] = "stopped"
            self.add_log(f"Штора '{curt['name']}': СТОП")
            return True

        def start_dir():
            if cmd == "open" and open_t:
                rt["state"] = "opening"
                rt["lastDir"] = "open"
                self.set_output(open_t, "1")
                self.add_log(f"Штора '{curt['name']}': Открытие ({travel} с)")
            elif cmd == "close" and close_t:
                rt["state"] = "closing"
                rt["lastDir"] = "close"
                self.set_output(close_t, "1")
                self.add_log(f"Штора '{curt['name']}': Закрытие ({travel} с)")

            def auto_stop():
                if open_t:
                    self.set_output(open_t, "0")
                if close_t:
                    self.set_output(close_t, "0")
                rt["state"] = "stopped"
                rt["position"] = 100 if cmd == "open" else 0
                if self.mqtt.connected:
                    self.mqtt.publish(f"/devices/mc_{curt_id}/controls/Position", str(rt["position"]), retain=True)
                self.add_log(f"Штора '{curt['name']}': ход завершён ({rt['position']}%)")

            t_stop = threading.Timer(travel, auto_stop)
            t_stop.daemon = True
            rt["timer"] = t_stop
            t_stop.start()

        t_delay = threading.Timer(0.25, start_dir)
        t_delay.daemon = True
        t_delay.start()
        return True

    # ------------------------------------------------------------------------
    # Фоновый цикл: тёплый пол (с дневной/ночной уставкой) и статус дня/ночи
    # ------------------------------------------------------------------------

    def _background_loop(self):
        last_night = None
        while not self._stop_event.is_set():
            time.sleep(5)
            if not self.config.get("engineEnabled", True):
                continue
            cur_night = self.is_night_now()
            if cur_night != last_night:
                last_night = cur_night
                if self.mqtt.connected:
                    self.mqtt.publish("/devices/mc_system/controls/NightMode", "1" if cur_night else "0", retain=True)
            with self.lock:
                zones = list(self.config.get("heating", []))
            for z in zones:
                self._eval_heating_zone(z, cur_night)

    def _eval_heating_zone(self, zone, is_night=False):
        zid = zone["id"]
        sensor = zone.get("sensorTopic", "")
        relay = zone.get("relayTopic", "")
        enabled = bool(zone.get("enabled", True))
        target = float((zone.get("nightTemp") if is_night and zone.get("nightTemp") else zone.get("targetTemp")) or 24.0)
        hyst = float(zone.get("hysteresis") or 0.5)
        max_temp = float(zone.get("maxTemp") or 31.0)

        rt = self.heating_runtime.setdefault(zid, {"currentTemp": None, "activeTarget": target, "isHeating": False, "sensorError": False, "overheat": False})
        rt["activeTarget"] = target

        raw_val = self.values.get(sensor)
        err_flag = bool(self.errors.get(sensor))
        temp = None
        if raw_val is not None and not err_flag:
            try:
                temp = float(raw_val)
            except Exception:
                temp = None

        rt["currentTemp"] = temp
        rt["sensorError"] = temp is None or err_flag

        if not enabled or rt["sensorError"]:
            if rt["isHeating"] and relay:
                self.set_output(relay, "0")
            rt["isHeating"] = False
            rt["overheat"] = False
        elif temp >= max_temp:
            rt["overheat"] = True
            if rt["isHeating"] and relay:
                self.set_output(relay, "0")
                self.add_log(f"Тёплый пол '{zone['name']}': перегрев {temp:.1f} C, нагрев выключен!")
            rt["isHeating"] = False
        else:
            rt["overheat"] = False
            if temp <= target - hyst and not rt["isHeating"]:
                rt["isHeating"] = True
                if relay:
                    self.set_output(relay, "1")
            elif temp >= target + hyst and rt["isHeating"]:
                rt["isHeating"] = False
                if relay:
                    self.set_output(relay, "0")

        if self.mqtt.connected:
            if temp is not None:
                self.mqtt.publish(f"/devices/mc_{zid}/controls/Current", f"{temp:.1f}", retain=True)
            self.mqtt.publish(f"/devices/mc_{zid}/controls/Heating", "1" if rt["isHeating"] else "0", retain=True)
            self.mqtt.publish(f"/devices/mc_{zid}/controls/SensorError", "1" if rt["sensorError"] else "0", retain=True)

    def _handle_virtual_command(self, obj_id, ctrl_id, value):
        if obj_id == "system":
            if ctrl_id == "NightMode":
                self.set_night_override("night" if str(value) in ("1", "true", "True") else "day")
            else:
                self.run_scene(ctrl_id)
            return

        curt = next((c for c in self.config.get("curtains", []) if c["id"] == obj_id), None)
        if curt:
            if ctrl_id == "Open":
                self.control_curtain(obj_id, "open")
            elif ctrl_id == "Close":
                self.control_curtain(obj_id, "close")
            elif ctrl_id == "Stop":
                self.control_curtain(obj_id, "stop")
            return

        with self.lock:
            zone = next((z for z in self.config.get("heating", []) if z["id"] == obj_id), None)
            if zone:
                if ctrl_id == "Enabled":
                    zone["enabled"] = str(value) in ("1", "true", "True")
                elif ctrl_id == "Target":
                    try:
                        zone["targetTemp"] = float(value)
                    except Exception:
                        pass
                self._save_config_file(self.config)
                self._eval_heating_zone(zone, self.is_night_now())

    def write_modbus_register_rpc(self, port_path, baud_rate, slave_id, reg_addr, value):
        hex_frame = build_modbus_write_single_register(slave_id, reg_addr, value)
        self.add_log(f"Modbus RPC: порт={port_path} адрес={slave_id} рег={reg_addr} знач={value} HEX={hex_frame}")
        if self.mqtt.connected:
            ok = self.mqtt.send_modbus_rpc(port_path, baud_rate, hex_frame)
            return {"ok": ok, "hex": hex_frame}
        return {"ok": False, "hex": hex_frame, "error": "Нет подключения к MQTT контроллера WB"}
