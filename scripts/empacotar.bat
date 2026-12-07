@echo off
chcp 65001 >nul
title monitor-earth - empacotar
cd /d "%~dp0"
python -c "import PIL" 2>nul || (
  echo Instalando a biblioteca Pillow ^(so na primeira vez^)...
  python -m pip install --user --quiet pillow
)
set PYTHONIOENCODING=utf-8
python empacotar.py %*
echo.
pause
