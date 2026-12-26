# -*- coding: utf-8 -*-
# Точка входа модуля WB MyControl.
# На контроллере Wiren Board запускается как systemd-сервис и автоматически
# подключается к локальному брокеру MQTT 127.0.0.1:1883.
# На ПК Windows запускается в локальном режиме для подготовки проекта и тестов.

import argparse
import os
import platform

from . import DEFAULT_WEB_PORT
from .engine import AutomationEngine
from .web_server import start_server


def default_config_path():
    if platform.system().lower() == "linux" and os.path.isdir("/etc"):
        return "/etc/wb-mycontrol/config.json"
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(base, "data", "config.json")


def main():
    parser = argparse.ArgumentParser(description="WB MyControl: собственный модуль автоматизации для Wiren Board")
    parser.add_argument("--config", default=default_config_path(), help="Путь к файлу config.json")
    parser.add_argument("--port", type=int, default=DEFAULT_WEB_PORT, help="HTTP-порт веб-интерфейса (по умолчанию 8090)")
    parser.add_argument("--auto-connect", action="store_true", help="Автоматически подключиться к MQTT при старте")
    args = parser.parse_args()

    engine = AutomationEngine(config_path=args.config)
    if args.auto_connect:
        engine.connect_mqtt()

    start_server(engine, host="0.0.0.0", port=args.port)


if __name__ == "__main__":
    main()
