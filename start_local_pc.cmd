@echo off
chcp 65001 >nul
title WB MyControl (локальный запуск на ПК)
cd /d "%~dp0"
echo Запуск WB MyControl на Python 3...
start "" http://localhost:8090
"C:\Users\1\AppData\Local\Programs\Python\Python312\python.exe" -m wb_mycontrol.main --port 8090
if errorlevel 1 (
  py -3 -m wb_mycontrol.main --port 8090
)
pause
