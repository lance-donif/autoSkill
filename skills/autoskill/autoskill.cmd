@echo off
setlocal DisableDelayedExpansion
if defined AUTOSKILL_BLOOD_BIN if exist "%AUTOSKILL_BLOOD_BIN%" goto run
set "AUTOSKILL_BLOOD_BIN=%~dp0autoskill-blood.exe"
if exist "%AUTOSKILL_BLOOD_BIN%" goto run
for %%I in (autoskill-blood.exe) do set "AUTOSKILL_BLOOD_BIN=%%~$PATH:I"
if defined AUTOSKILL_BLOOD_BIN goto run
echo {"error":"Set AUTOSKILL_BLOOD_BIN to the path of autoskill-blood.exe."} 1>&2
exit /b 3
:run
"%AUTOSKILL_BLOOD_BIN%" %*
exit /b %ERRORLEVEL%
