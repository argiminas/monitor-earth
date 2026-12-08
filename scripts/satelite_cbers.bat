@echo off
chcp 65001 >nul
title monitor-earth - satelite CBERS (fora de SC)
cd /d "%~dp0"
python -c "import PIL, numpy, pmtiles" 2>nul || (
  echo Instalando bibliotecas gratuitas ^(so na primeira vez^)...
  python -m pip install --user --quiet pillow numpy pmtiles
)
set PYTHONIOENCODING=utf-8
rem Numero do processo (como esta no nome do poligono) e largura da faixa em km
python satelite_cbers.py 851.332 5
echo.
pause
