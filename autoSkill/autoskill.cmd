@echo off
setlocal DisableDelayedExpansion
set "SKILL_DIR=%~dp0"
if "%SKILL_DIR:~-1%"=="\" set "SKILL_DIR=%SKILL_DIR:~0,-1%"
for %%I in ("%SKILL_DIR%\..") do set "REPO_ROOT=%%~fI"
set "HOOKLESS_PY=%SKILL_DIR%\scripts\autoskill-hookless-runtime.py"

if not defined AUTOSKILL_ROOT set "AUTOSKILL_ROOT=%SKILL_DIR%"
if not defined AUTOSKILL_UI_DIR (
  if exist "%SKILL_DIR%\frontend" (
    set "AUTOSKILL_UI_DIR=%SKILL_DIR%\frontend"
  ) else if exist "%REPO_ROOT%\frontend" (
    set "AUTOSKILL_UI_DIR=%REPO_ROOT%\frontend"
  )
)

set "VENDOR_DIR=%SKILL_DIR%\vendor\win-x64"
if not exist "%VENDOR_DIR%" set "VENDOR_DIR=%REPO_ROOT%\vendor\win-x64"

if exist "%VENDOR_DIR%" (
  if exist "%VENDOR_DIR%\node\node.exe" (
    if not defined AUTOSKILL_NODE_BIN set "AUTOSKILL_NODE_BIN=%VENDOR_DIR%\node\node.exe"
    set "PATH=%VENDOR_DIR%\node;%PATH%"
  )
  if not defined AUTOSKILL_BROWSER_PATH if exist "%VENDOR_DIR%\chrome\chrome-win64\chrome.exe" (
    set "AUTOSKILL_BROWSER_PATH=%VENDOR_DIR%\chrome\chrome-win64\chrome.exe"
  )
  if exist "%VENDOR_DIR%\bin" (
    set "PATH=%VENDOR_DIR%\bin;%PATH%"
  )
  if not defined AUTOSKILL_BROWSER_CLI_BIN if exist "%VENDOR_DIR%\bin\agent-browser.exe" (
    set "AUTOSKILL_BROWSER_CLI_BIN=%VENDOR_DIR%\bin\agent-browser.exe"
  )
)
if not defined AUTOSKILL_MARROW_BIN (
  if exist "%SKILL_DIR%\marrow_run.exe" (
    set "AUTOSKILL_MARROW_BIN=%SKILL_DIR%\marrow_run.exe"
  ) else if exist "%REPO_ROOT%\marrow_run.exe" (
    set "AUTOSKILL_MARROW_BIN=%REPO_ROOT%\marrow_run.exe"
  )
)
if not defined AUTOSKILL_BROWSER_CLI_BIN if defined APPDATA if exist "%APPDATA%\npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe" (
  set "AUTOSKILL_BROWSER_CLI_BIN=%APPDATA%\npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe"
)

rem Route G3-R2-10 v4 hookless commands when Python runtime is present.
set "USE_HOOKLESS=0"
if /I "%~1"=="locator-lock" set "USE_HOOKLESS=1"
if /I "%~1"=="trie-plan" set "USE_HOOKLESS=1"
if /I "%~1"=="trie-autopilot" set "USE_HOOKLESS=1"
if /I "%~1"=="case" if /I "%~2"=="lint-ast" set "USE_HOOKLESS=1"
if "%USE_HOOKLESS%"=="1" if exist "%HOOKLESS_PY%" (
  where python >nul 2>nul
  if not errorlevel 1 (
    python "%HOOKLESS_PY%" %*
    exit /b %ERRORLEVEL%
  )
)

if defined AUTOSKILL_BLOOD_BIN if exist "%AUTOSKILL_BLOOD_BIN%" goto run
if exist "%SKILL_DIR%\autoskill-blood.exe" (
  set "AUTOSKILL_BLOOD_BIN=%SKILL_DIR%\autoskill-blood.exe"
  goto run
)
if exist "%REPO_ROOT%\autoskill-blood.exe" (
  set "AUTOSKILL_BLOOD_BIN=%REPO_ROOT%\autoskill-blood.exe"
  goto run
)
for %%I in (autoskill-blood.exe) do set "AUTOSKILL_BLOOD_BIN=%%~$PATH:I"
if defined AUTOSKILL_BLOOD_BIN goto run

where blood >nul 2>nul
if errorlevel 1 goto try_blood_home
if not exist "%REPO_ROOT%\workspace.blood" goto missing
pushd "%REPO_ROOT%"
blood run autoskill_bin.main -- %*
set "AUTOSKILL_EXIT=%ERRORLEVEL%"
popd
exit /b %AUTOSKILL_EXIT%

:try_blood_home
if not defined BLOOD_HOME goto missing
set "BLOOD_TOOL=%BLOOD_HOME%\bin\blood.exe"
if not exist "%BLOOD_TOOL%" set "BLOOD_TOOL=%BLOOD_HOME%\blood.exe"
if not exist "%BLOOD_TOOL%" goto missing
if not exist "%REPO_ROOT%\workspace.blood" goto missing
pushd "%REPO_ROOT%"
"%BLOOD_TOOL%" run autoskill_bin.main -- %*
set "AUTOSKILL_EXIT=%ERRORLEVEL%"
popd
exit /b %AUTOSKILL_EXIT%

:missing
echo {"error":"autoskill-blood.exe not found. Run from the extracted autoSkill folder or set AUTOSKILL_BLOOD_BIN."} 1>&2
exit /b 3

:run
"%AUTOSKILL_BLOOD_BIN%" %*
exit /b %ERRORLEVEL%
