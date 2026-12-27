@echo off
rem autoSkill Blood single-CLI entry point (Windows cmd.exe).
setlocal

if defined AUTOSKILL_BLOOD_BIN (
  if exist "%AUTOSKILL_BLOOD_BIN%" (
    "%AUTOSKILL_BLOOD_BIN%" %*
    exit /b %ERRORLEVEL%
  )
)

set "HERE=%~dp0"
if exist "%HERE%autoskill-blood.exe" (
  "%HERE%autoskill-blood.exe" %*
  exit /b %ERRORLEVEL%
)

where autoskill-blood >nul 2>nul
if %ERRORLEVEL%==0 (
  autoskill-blood %*
  exit /b %ERRORLEVEL%
)

echo {"error":"autoskill-blood.exe not found. Set AUTOSKILL_BLOOD_BIN or build with Blood on Windows (--target windows-x64)."} 1>&2
exit /b 3
