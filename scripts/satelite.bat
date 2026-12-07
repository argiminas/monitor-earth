@echo off
chcp 65001 >nul
title monitor-earth - satelite offline
cd /d "%~dp0"
python -c "import PIL, shapefile, pmtiles" 2>nul || (
  echo Instalando bibliotecas gratuitas ^(so na primeira vez^)...
  python -m pip install --user --quiet pillow pyshp pmtiles
)
set PYTHONIOENCODING=utf-8
rem Para trocar as cidades, edite a linha abaixo (nomes entre aspas, separados por espaco)
python satelite.py "Criciuma" "Cocal do Sul" "Urussanga" "Treze de Maio" "Orleans" "Lauro Muller" "Nova Veneza" "Grao-Para" "Ituporanga"
echo.
pause
