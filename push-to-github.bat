@echo off
title Push to GitHub - UNILORIN Maps
cd /d "C:\Users\LENOVO\unilorin-map"
if errorlevel 1 cd /d "%~dp0"
echo Staging LICENSE (if changed)...
git add LICENSE
git status --short
git commit -m "Add license"
if errorlevel 1 echo Nothing new to commit - pushing anyway...
git push origin main
echo.
echo Done. Press any key to close.
pause >nul
