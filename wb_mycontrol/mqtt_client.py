# -*- coding: utf-8 -*-
# Встроенный MQTT 3.1.1 клиент на стандартной библиотеке Python 3 (без pip/paho).
# Работает на любом контроллере Wiren Board (WB6/WB7/WB8) и на Windows ПК.
# Поддерживает подписку на /devices/#, публикацию виртуальных устройств
# по конвенции Wiren Board и вызов MQTT RPC (wb-mqtt-serial).

import json
import socket
import struct
import threading
import time


class SimpleMqttClient:
    """Минимальный потокобезопасный MQTT 3.1.1 клиент поверх TCP."""

    def __init__(self, on_message=None, on_status=None):
        self.on_message = on_message
        self.on_status = on_status
        self.host = "127.0.0.1"
        self.port = 1883
        self.username = ""
        self.password = ""
        self._sock = None
        self._send_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread = None
        self._ping_thread = None
        self._packet_id = 1
        self.connected = False
        self.status_text = "Не подключено"

    @staticmethod
    def _encode_length(length):
        out = bytearray()
        while True:
            digit = length % 128
            length //= 128
            if length > 0:
                digit |= 0x80
            out.append(digit)
            if length == 0:
                break
        return bytes(out)

    @staticmethod
    def _encode_string(text):
        raw = (text or "").encode("utf-8")
        return struct.pack("!H", len(raw)) + raw

    def _emit_status(self, state, message):
        self.status_text = message
        if self.on_status:
            try:
                self.on_status(state, message)
            except Exception:
                pass

    def connect(self, host="127.0.0.1", port=1883, username="", password=""):
        self.disconnect()
        self.host = host.strip()
        self.port = int(port or 1883)
        self.username = username or ""
        self.password = password or ""
        self._stop_event.clear()

        self._thread = threading.Thread(target=self._run_loop, daemon=True)
        self._thread.start()

    def disconnect(self):
        self._stop_event.set()
        self.connected = False
        with self._send_lock:
            if self._sock:
                try:
                    self._sock.close()
                except Exception:
                    pass
                self._sock = None

    def _send_raw(self, data):
        with self._send_lock:
            if not self._sock:
                return False
            try:
                self._sock.sendall(data)
                return True
            except Exception:
                return False

    def subscribe(self, topic):
        if not self.connected:
            return False
        pid = self._packet_id
        self._packet_id = (self._packet_id % 65535) + 1
        body = struct.pack("!H", pid) + self._encode_string(topic) + b"\x00"
        pkt = b"\x82" + self._encode_length(len(body)) + body
        return self._send_raw(pkt)

    def publish(self, topic, payload, retain=False):
        if not self.connected:
            return False
        header = 0x31 if retain else 0x30
        body = self._encode_string(topic) + str(payload).encode("utf-8")
        pkt = bytes([header]) + self._encode_length(len(body)) + body
        return self._send_raw(pkt)

    def publish_wb_virtual_device(self, dev_id, title, controls):
        """
        Публикует виртуальное устройство в MQTT по конвенции Wiren Board,
        чтобы оно появилось в веб-интерфейсе WB, HomeKit, Алисе, Sprut.hub и HA.
        controls: список словарей {id, title, type, value, readonly, min, max, order}
        """
        if not self.connected:
            return
        self.publish(f"/devices/{dev_id}/meta", json.dumps({"title": {"ru": title, "en": title}}, ensure_ascii=False), retain=True)
        self.publish(f"/devices/{dev_id}/meta/name", title, retain=True)
        for idx, c in enumerate(controls):
            cid = c["id"]
            meta = {
                "type": c.get("type", "switch"),
                "readonly": bool(c.get("readonly", False)),
                "order": c.get("order", idx + 1),
                "title": {"ru": c.get("title", cid), "en": c.get("title", cid)},
            }
            if "min" in c:
                meta["min"] = c["min"]
            if "max" in c:
                meta["max"] = c["max"]
            self.publish(f"/devices/{dev_id}/controls/{cid}/meta", json.dumps(meta, ensure_ascii=False), retain=True)
            self.publish(f"/devices/{dev_id}/controls/{cid}/meta/type", meta["type"], retain=True)
            self.publish(f"/devices/{dev_id}/controls/{cid}/meta/readonly", "1" if meta["readonly"] else "0", retain=True)
            if "value" in c:
                self.publish(f"/devices/{dev_id}/controls/{cid}", c["value"], retain=True)

    def send_modbus_rpc(self, port_path, baud_rate, hex_frame, response_size=8, client_id="wb_mycontrol", req_id=1):
        """
        Отправляет сырой HEX-кадр Modbus RTU через штатный MQTT RPC контроллера
        (/rpc/v1/wb-mqtt-serial/port/Load/<client_id>), без остановки wb-mqtt-serial и без SSH.
        """
        payload = json.dumps({
            "id": req_id,
            "params": {
                "path": port_path,
                "baud_rate": int(baud_rate),
                "parity": "N",
                "data_bits": 8,
                "stop_bits": 2,
                "format": "HEX",
                "msg": hex_frame,
                "response_size": int(response_size),
            },
        })
        return self.publish(f"/rpc/v1/wb-mqtt-serial/port/Load/{client_id}", payload, retain=False)

    def _run_loop(self):
        # Автопереподключение при обрыве (важно для фоновой работы на контроллере)
        while not self._stop_event.is_set():
            try:
                self._emit_status("connecting", f"Подключение к {self.host}:{self.port}...")
                sock = socket.create_connection((self.host, self.port), timeout=10)
                sock.settimeout(65)
                with self._send_lock:
                    self._sock = sock

                # Отправка пакета CONNECT
                client_id = f"wb-mycontrol-{int(time.time()) % 100000}"
                flags = 0x02  # Clean session
                parts = [self._encode_string(client_id)]
                if self.username:
                    flags |= 0x80
                    parts.append(self._encode_string(self.username))
                    if self.password:
                        flags |= 0x40
                        parts.append(self._encode_string(self.password))
                var_hdr = self._encode_string("MQTT") + bytes([0x04, flags, 0x00, 0x3C])
                body = var_hdr + b"".join(parts)
                self._send_raw(b"\x10" + self._encode_length(len(body)) + body)

                # Запуск потока keepalive PINGREQ
                self._ping_thread = threading.Thread(target=self._ping_loop, args=(sock,), daemon=True)
                self._ping_thread.start()

                buf = bytearray()
                while not self._stop_event.is_set():
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    buf.extend(chunk)
                    buf = self._parse_buffer(buf)

            except Exception as e:
                if not self._stop_event.is_set():
                    self._emit_status("error", f"Ошибка MQTT ({self.host}:{self.port}): {e}")
            finally:
                self.connected = False
                with self._send_lock:
                    if self._sock:
                        try:
                            self._sock.close()
                        except Exception:
                            pass
                        self._sock = None

            if not self._stop_event.is_set():
                time.sleep(4)

    def _ping_loop(self, sock):
        while not self._stop_event.is_set():
            time.sleep(25)
            with self._send_lock:
                if self._sock is not sock or not self.connected:
                    return
                try:
                    sock.sendall(b"\xc0\x00")
                except Exception:
                    return

    def _parse_buffer(self, buf):
        while len(buf) >= 2:
            header = buf[0]
            pkt_type = (header >> 4) & 0x0F
            multiplier = 1
            rem_len = 0
            idx = 1
            has_len = False
            while idx < len(buf):
                encoded = buf[idx]
                idx += 1
                rem_len += (encoded & 0x7F) * multiplier
                if (encoded & 0x80) == 0:
                    has_len = True
                    break
                multiplier *= 128
                if idx > 5:
                    return bytearray()
            if not has_len or len(buf) < idx + rem_len:
                return buf

            payload = bytes(buf[idx : idx + rem_len])
            del buf[: idx + rem_len]

            if pkt_type == 2 and len(payload) >= 2:
                # CONNACK
                if payload[1] == 0:
                    self.connected = True
                    self._emit_status("connected", f"Подключено к {self.host}:{self.port}")
                    self.subscribe("/devices/#")
                    self.subscribe("/rpc/v1/wb-mqtt-serial/port/Load/wb_mycontrol/reply")
                else:
                    self._emit_status("error", f"Брокер MQTT отказал (код {payload[1]})")
                    self._stop_event.set()
            elif pkt_type == 3 and len(payload) >= 2:
                # PUBLISH
                qos = (header >> 1) & 0x03
                retain = (header & 0x01) == 1
                tlen = struct.unpack("!H", payload[:2])[0]
                pos = 2 + tlen
                if pos > len(payload):
                    continue
                topic = payload[2:pos].decode("utf-8", errors="replace")
                if qos > 0:
                    pos += 2
                value = payload[pos:].decode("utf-8", errors="replace")
                if self.on_message:
                    try:
                        self.on_message(topic, value, retain)
                    except Exception:
                        pass
        return buf


def calc_modbus_crc16(data_bytes):
    """Расчет контрольной суммы Modbus RTU CRC16 (младший байт первым)."""
    crc = 0xFFFF
    for b in data_bytes:
        crc ^= b
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return struct.pack("<H", crc)


def build_modbus_write_single_register(slave_id, reg_addr, value):
    """Формирует HEX-кадр Modbus RTU функции 0x06 (Write Single Register)."""
    pdu = struct.pack(">BBHH", int(slave_id), 0x06, int(reg_addr), int(value) & 0xFFFF)
    frame = pdu + calc_modbus_crc16(pdu)
    return frame.hex().upper()
