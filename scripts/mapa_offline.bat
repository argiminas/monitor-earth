@echo off
chcp 65001 >nul
title monitor-earth - mapa de ruas e relevo offline
cd /d "%~dp0"
python -c "import PIL, shapefile, pmtiles, numpy" 2>nul || (
  echo Instalando bibliotecas gratuitas ^(so na primeira vez^)...
  python -m pip install --user --quiet pillow pyshp pmtiles numpy
)
set PYTHONIOENCODING=utf-8
rem Cidades de SC (nomes entre aspas, separados por espaco). Altamira entra sozinha (pelo pacote).
python mapa_offline.py "Criciuma" "Cocal do Sul" "Urussanga" "Treze de Maio" "Orleans" "Lauro Muller" "Nova Veneza" "Grao-Para" "Ituporanga" "Pedras Grandes" "Morro da Fumaca" "Icara"
echo.
pause
