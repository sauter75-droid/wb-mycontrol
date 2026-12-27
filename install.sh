#!/bin/bash
# Установка и обновление WB MyControl с GitHub на любой контроллер Wiren Board (WB6, WB7, WB8).
# Скрипт НЕ затирает существующий файл настроек /etc/wb-mycontrol/config.json.

set -e

REPO_OWNER="${REPO_OWNER:-sauter75-droid}"
REPO_NAME="${REPO_NAME:-wb-mycontrol}"
BRANCH="${BRANCH:-main}"

APP_DIR="/opt/wb-mycontrol"
CFG_DIR="/etc/wb-mycontrol"
SERVICE_FILE="/etc/systemd/system/wb-mycontrol.service"
TMP_DIR="/tmp/wb-mycontrol-install"

echo "=== Установка WB MyControl с GitHub (${REPO_OWNER}/${REPO_NAME}) ==="

if ! command -v python3 >/dev/null 2>&1; then
  echo "Ошибка: python3 не найден."
  exit 1
fi

rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR" "$APP_DIR" "$CFG_DIR"

if [ -n "${GH_TOKEN:-}" ]; then
  TAR_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/tarball/${BRANCH}"
  echo "Скачивание архива через GitHub API..."
  curl -fsSL -H "Authorization: Bearer ${GH_TOKEN}" -H "Accept: application/vnd.github+json" "$TAR_URL" -o "$TMP_DIR/src.tar.gz"
else
  TAR_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/archive/refs/heads/${BRANCH}.tar.gz"
  echo "Скачивание архива: $TAR_URL"
  curl -fsSL "$TAR_URL" -o "$TMP_DIR/src.tar.gz"
fi

tar -xzf "$TMP_DIR/src.tar.gz" -C "$TMP_DIR"
EXTRACTED_DIR="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"

if [ ! -d "$EXTRACTED_DIR/wb_mycontrol" ]; then
  echo "Ошибка: в архиве не найдена папка wb_mycontrol."
  exit 1
fi

rm -rf "$APP_DIR/wb_mycontrol"
cp -r "$EXTRACTED_DIR/wb_mycontrol" "$APP_DIR/"
cp "$EXTRACTED_DIR/deploy/wb-mycontrol.service" "$SERVICE_FILE"
rm -rf "$TMP_DIR"

systemctl daemon-reload
systemctl enable wb-mycontrol.service
systemctl restart wb-mycontrol.service

IP="$(hostname -I | awk '{print $1}')"
echo ""
echo "Готово! WB MyControl установлен и запущен."
echo "Откройте в браузере: http://${IP}:8090"
echo "Файл настроек объекта: ${CFG_DIR}/config.json"
echo "Проверка статуса: systemctl status wb-mycontrol"
