@echo off
setlocal DisableDelayedExpansion
set "SCRIPT_DIR=%~dp0"
for %%I in ("%SCRIPT_DIR%..\..") do set "BUNDLE_ROOT=%%~fI"
set "VENDOR_DIR=%BUNDLE_ROOT%\vendor\win-x64"

if not defined AUTOSKILL_ROOT set "AUTOSKILL_ROOT=%BUNDLE_ROOT%"
if not defined AUTOSKILL_UI_DIR if exist "%BUNDLE_ROOT%\frontend" set "AUTOSKILL_UI_DIR=%BUNDLE_ROOT%\frontend"

if exist "%VENDOR_DIR%" (
  if exist "%VENDOR_DIR%\node\node.exe" (
    if not defined AUTOSKILL_NODE_BIN set "AUTOSKILL_NODE_BIN=%VENDOR_DIR%\node\node.exe"
    set "PATH=%VENDOR_DIR%\node;%BUNDLE_ROOT%\node_modules\.bin;%PATH%"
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
  if not defined AUTOSKILL_MARROW_BIN if exist "%BUNDLE_ROOT%\marrow_run.exe" (
    set "AUTOSKILL_MARROW_BIN=%BUNDLE_ROOT%\marrow_run.exe"
  )
)
if not defined AUTOSKILL_BROWSER_CLI_BIN if defined APPDATA if exist "%APPDATA%\npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe" (
  set "AUTOSKILL_BROWSER_CLI_BIN=%APPDATA%\npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe"
)

if defined AUTOSKILL_BLOOD_BIN if exist "%AUTOSKILL_BLOOD_BIN%" goto run
if exist "%BUNDLE_ROOT%\autoskill-blood.exe" (
  set "AUTOSKILL_BLOOD_BIN=%BUNDLE_ROOT%\autoskill-blood.exe"
  goto run
)
if exist "%SCRIPT_DIR%autoskill-blood.exe" (
  set "AUTOSKILL_BLOOD_BIN=%SCRIPT_DIR%autoskill-blood.exe"
  goto run
)
for %%I in (autoskill-blood.exe) do set "AUTOSKILL_BLOOD_BIN=%%~$PATH:I"
if defined AUTOSKILL_BLOOD_BIN goto run

where blood >nul 2>nul
if errorlevel 1 goto try_blood_home
if not exist "%BUNDLE_ROOT%\workspace.blood" goto missing
pushd "%BUNDLE_ROOT%"
blood run autoskill_bin.main -- %*
set "AUTOSKILL_EXIT=%ERRORLEVEL%"
popd
exit /b %AUTOSKILL_EXIT%

:try_blood_home
if not defined BLOOD_HOME goto missing
set "BLOOD_TOOL=%BLOOD_HOME%\bin\blood.exe"
if not exist "%BLOOD_TOOL%" set "BLOOD_TOOL=%BLOOD_HOME%\blood.exe"
if not exist "%BLOOD_TOOL%" goto missing
if not exist "%BUNDLE_ROOT%\workspace.blood" goto missing
pushd "%BUNDLE_ROOT%"
"%BLOOD_TOOL%" run autoskill_bin.main -- %*
set "AUTOSKILL_EXIT=%ERRORLEVEL%"
popd
exit /b %AUTOSKILL_EXIT%

:missing
echo {"error":"autoskill-blood.exe not found. Run from the extracted offline bundle or set AUTOSKILL_BLOOD_BIN."} 1>&2
exit /b 3

:run
"%AUTOSKILL_BLOOD_BIN%" %*
exit /b %ERRORLEVEL%
