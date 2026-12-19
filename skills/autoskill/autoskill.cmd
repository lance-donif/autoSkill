@echo off
rem autoSkill entry point. Everything it needs is inside this folder; nothing is downloaded.
setlocal
set "AUTOSKILL_HOME=%~dp0"
set "AUTOSKILL_NODE=%AUTOSKILL_HOME%vendor\windows-x64\node\node.exe"
if exist "%AUTOSKILL_NODE%" goto :run
if defined AUTOSKILL_DEV_NODE (
  set "AUTOSKILL_NODE=%AUTOSKILL_DEV_NODE%"
  goto :run
)
if not exist "%AUTOSKILL_HOME%..\..\package-lock.json" goto :missing
set "AUTOSKILL_FOUND_NODE="
for /f "delims=" %%I in ('where node 2^>nul') do (
  if not defined AUTOSKILL_FOUND_NODE set "AUTOSKILL_FOUND_NODE=%%I"
)
if not defined AUTOSKILL_FOUND_NODE goto :missing
set "AUTOSKILL_NODE=%AUTOSKILL_FOUND_NODE%"
:run
"%AUTOSKILL_NODE%" "%AUTOSKILL_HOME%app\autoskill\main.mjs" %*
exit /b %errorlevel%
:missing
echo {"error": "bundled runtime not found under vendor\\windows-x64. Use the complete Windows offline package; nothing is downloaded."}
exit /b 3
