# -*- coding: utf-8 -*-
# Встроенный веб-сервер модуля WB MyControl на стандартной библиотеке Python 3.
# Раздаёт веб-интерфейс (работает и на контроллере WB, и на ПК),
# принимает настройки объекта и транслирует живые события шины по SSE.

import json
import mimetypes
import os
import queue
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from . import APP_ID, APP_TITLE, APP_VERSION
from .engine import classify_control
from .wb_tools import (
    adopt_new_module_baud,
    create_full_backup,
    delete_user_template,
    list_backups,
    list_serial_ports,
    list_user_templates,
    replace_burned_module,
    restore_full_backup,
    save_user_template,
    start_fw_update_all,
)

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")


def get_local_ips():
    """Возвращает локальные IPv4 адреса с приоритетом обычной сети 192.168.x.x."""
    ips = set()
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    ordered = sorted(ips, key=lambda ip: (0 if ip.startswith("192.168.") else 1 if ip.startswith("10.") else 2, ip))
    return ordered


def make_handler(engine, web_port):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            # Отключаем спам каждого HTTP-запроса в stdout (бережем eMMC на контроллере)
            pass

        def _send_json(self, status, data):
            raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                return {}
            raw = self.rfile.read(min(length, 5 * 1024 * 1024))
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            path = urlparse(self.path).path

            # Живой поток событий SSE
            if path == "/api/events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "keep-alive")
                self.end_headers()

                q = queue.Queue(maxsize=100)
                engine.add_listener(q)
                try:
                    # Сразу отправляем текущий статус MQTT
                    init_chunk = f"event: mqtt_status\ndata: {json.dumps(engine.mqtt_status, ensure_ascii=False)}\n\n"
                    self.wfile.write(init_chunk.encode("utf-8"))
                    self.wfile.flush()

                    while True:
                        try:
                            ev_type, payload = q.get(timeout=15)
                            chunk = f"event: {ev_type}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                            self.wfile.write(chunk.encode("utf-8"))
                            self.wfile.flush()
                        except queue.Empty:
                            self.wfile.write(b": keepalive\n\n")
                            self.wfile.flush()
                except Exception:
                    pass
                finally:
                    engine.remove_listener(q)
                return

            if path == "/api/info":
                return self._send_json(
                    200,
                    {
                        "appId": APP_ID,
                        "appTitle": APP_TITLE,
                        "version": APP_VERSION,
                        "port": web_port,
                        "ips": get_local_ips(),
                        "mqtt": engine.mqtt_status,
                        "demoMode": engine.demo_mode,
                        "configPath": engine.config_path,
                    },
                )

            if path == "/api/config":
                with engine.lock:
                    return self._send_json(200, {"config": engine.config})

            if path == "/api/state":
                return self._send_json(
                    200,
                    {
                        "mqtt": engine.mqtt_status,
                        "isNight": engine.is_night_now(),
                        "curtains": {
                            k: {"state": v.get("state"), "position": v.get("position", 0)}
                            for k, v in engine.curtain_runtime.items()
                        },
                        "heating": engine.heating_runtime,
                        "motion": {
                            k: {"active": v.get("active", False), "lastTrigger": v.get("lastTrigger", "")}
                            for k, v in engine.motion_runtime.items()
                        },
                        "autoRules": {
                            k: {
                                "active": v.get("active", False),
                                "lastTrigger": v.get("lastTrigger", ""),
                                "lastValue": v.get("lastValue"),
                            }
                            for k, v in engine.auto_runtime.items()
                        },
                        "logs": engine.recent_logs[-40:],
                    },
                )

            if path == "/api/tools/backups":
                return self._send_json(200, list_backups(engine))

            if path == "/api/tools/ports":
                return self._send_json(200, {"ports": list_serial_ports()})

            if path == "/api/tools/templates":
                return self._send_json(200, list_user_templates())

            if path == "/api/devices":
                out = []
                for dev_id, d in engine.devices.items():
                    ctrls = []
                    for cid, c in d["controls"].items():
                        ctrls.append({**c, "role": classify_control(dev_id, cid, c)})
                    out.append({"id": dev_id, "title": d["title"], "controls": ctrls})
                return self._send_json(200, {"status": engine.mqtt_status, "devices": out})

            # Раздача статики веб-интерфейса
            rel = "index.html" if path == "/" else path.lstrip("/")
            full = os.path.normpath(os.path.join(STATIC_DIR, rel))
            if full.startswith(os.path.normpath(STATIC_DIR)) and os.path.isfile(full):
                ctype, _ = mimetypes.guess_type(full)
                if not ctype:
                    ctype = "application/octet-stream"
                if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                    ctype += "; charset=utf-8"
                with open(full, "rb") as f:
                    body = f.read()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            self._send_json(404, {"error": "Не найдено"})

        def do_POST(self):
            path = urlparse(self.path).path
            try:
                body = self._read_json()
            except Exception as e:
                return self._send_json(400, {"error": f"Неверный JSON: {e}"})

            if path == "/api/config":
                if not isinstance(body, dict) or "rooms" not in body:
                    return self._send_json(400, {"error": "Неверная структура конфигурации"})
                engine.update_config(body)
                return self._send_json(200, {"ok": True})

            if path == "/api/config/reset":
                from .engine import create_default_config
                fresh = create_default_config()
                fresh["mqtt"] = engine.config.get("mqtt", fresh["mqtt"])
                engine.update_config(fresh)
                return self._send_json(200, {"ok": True, "config": engine.config})

            if path == "/api/mqtt/connect":
                engine.demo_mode = False
                engine.connect_mqtt(
                    host=body.get("host", "127.0.0.1"),
                    port=body.get("port", 1883),
                    username=body.get("username", ""),
                    password=body.get("password", ""),
                )
                return self._send_json(200, {"ok": True})

            if path == "/api/mqtt/disconnect":
                engine.disconnect_mqtt()
                return self._send_json(200, {"ok": True})

            if path == "/api/demo/toggle":
                engine.demo_mode = bool(body.get("enabled", not engine.demo_mode))
                if engine.demo_mode:
                    engine.disconnect_mqtt()
                    engine.values["wb-m1w2_15/External Sensor 1"] = "23.4"
                    engine._on_mqtt_status("connected", "Демо-стенд активен (локально)")
                else:
                    engine._on_mqtt_status("disconnected", "Не подключено")
                return self._send_json(200, {"ok": True, "demoMode": engine.demo_mode})

            if path == "/api/demo/simulate":
                topic = body.get("topic", "")
                value = body.get("value", "1")
                role = body.get("role", "input")
                engine.simulate_event(topic, value, role=role)
                return self._send_json(200, {"ok": True})

            if path == "/api/control/set":
                topic = body.get("topic", "")
                value = body.get("value", "1")
                ok = engine.set_output(topic, value)
                return self._send_json(200, {"ok": ok})

            if path == "/api/curtain/cmd":
                ok = engine.control_curtain(body.get("id", ""), body.get("cmd", "stop"))
                return self._send_json(200, {"ok": ok})

            if path == "/api/scene/run":
                ok = engine.run_scene(body.get("id", ""))
                return self._send_json(200, {"ok": ok})

            if path == "/api/night/set":
                engine.set_night_override(body.get("mode", "auto"))
                return self._send_json(200, {"ok": True, "isNight": engine.is_night_now()})

            if path == "/api/rpc/modbus_write":
                res = engine.write_modbus_register_rpc(
                    port_path=body.get("port", "/dev/ttyRS485-1"),
                    baud_rate=body.get("baudRate", 9600),
                    slave_id=body.get("slaveId", 1),
                    reg_addr=body.get("regAddr", 9),
                    value=body.get("value", 5),
                )
                return self._send_json(200, res)

            if path == "/api/tools/adopt_module":
                res = adopt_new_module_baud(
                    engine,
                    port_path=body.get("port", "/dev/ttyRS485-2"),
                    current_slave=body.get("currentSlave", 1),
                    target_baud=body.get("targetBaud", 115200),
                    new_slave=body.get("newSlave"),
                    current_baud=body.get("currentBaud", 9600),
                )
                return self._send_json(200, res)

            if path == "/api/tools/replace_module":
                res = replace_burned_module(engine, body.get("oldDevId", ""), body.get("newDevId", ""))
                return self._send_json(200, res)

            if path == "/api/tools/backup_create":
                res = create_full_backup(engine, label=body.get("label", ""))
                return self._send_json(200, res)

            if path == "/api/tools/backup_restore":
                res = restore_full_backup(engine, body.get("filename", ""))
                return self._send_json(200, res)

            if path == "/api/tools/fw_update_all":
                res = start_fw_update_all(engine)
                return self._send_json(200, res)

            if path == "/api/tools/publish_rooms":
                engine.publish_all_virtual_devices()
                return self._send_json(200, {"ok": True})

            if path == "/api/tools/template_save":
                res = save_user_template(engine, body.get("filename", ""), body.get("content", ""))
                return self._send_json(200, res)

            if path == "/api/tools/template_delete":
                res = delete_user_template(engine, body.get("filename", ""))
                return self._send_json(200, res)

            return self._send_json(404, {"error": "Неизвестный метод API"})

    return Handler


def start_server(engine, host="0.0.0.0", port=8090):
    httpd = ThreadingHTTPServer((host, int(port)), make_handler(engine, port))
    ips = get_local_ips()
    print(f"{APP_TITLE} v{APP_VERSION} запущен: http://localhost:{port}")
    if ips:
        print(f"Адрес в локальной сети (для телефона / Wi-Fi): http://{ips[0]}:{port}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
