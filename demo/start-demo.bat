@echo off
rem Start the cesium-sog demo: start-demo.bat <data folder>
cd /d "%~dp0.."
if "%~1"=="" (
  node demo\serve.mjs --data demo\data --open
) else (
  node demo\serve.mjs --data "%~1" --open
)
pause
