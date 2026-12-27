#!/bin/bash
# Локальный установщик модуля WB MyControl на контроллер Wiren Board (WB6, WB7, WB8).

set -e

SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="/opt/wb-mycontrol"
CFG_DIR="/etc/wb-mycontrol"
SERVICE_FILE="/etc/systemd/system/wb-mycontrol.service"

echo "Установка WB MyControl в $APP_DIR..."
mkdir -p "$APP_DIR" "$CFG_DIR"
rm -rf "$APP_DIR/wb_mycontrol"
cp -r "$SRC_DIR/wb_mycontrol" "$APP_DIR/"

cp "$SRC_DIR/deploy/wb-mycontrol.service" "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable wb-mycontrol.service
systemctl restart wb-mycontrol.service

IP="$(hostname -I | awk '{print $1}')"
echo ""
echo "Готово! Модуль WB MyControl установлен и запущен."
echo "Откройте в браузере: http://${IP}:8090"
echo "Проверка статуса: systemctl status wb-mycontrol"
