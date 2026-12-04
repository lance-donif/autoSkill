@echo off
setlocal
set "HERE=%~dp0"
set "PY=%HERE%vendor\windows-x64\python\python.exe"
if not exist "%PY%" set "PY=python"
set "PYTHONPATH=%HERE%"
set "PYTHONUTF8=1"
set "PYTHONDONTWRITEBYTECODE=1"
"%PY%" -m autoskill_v3.cli %*
