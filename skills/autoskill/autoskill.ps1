# autoSkill Blood single-CLI entry point (Windows PowerShell).
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$PassArgs
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$bundleRoot = [System.IO.Path]::GetFullPath((Join-Path $here '..\..'))
$vendorDir = Join-Path $bundleRoot 'vendor\win-x64'

if (-not $env:AUTOSKILL_ROOT) { $env:AUTOSKILL_ROOT = $bundleRoot }
$uiDir = Join-Path $bundleRoot 'frontend'
if (-not $env:AUTOSKILL_UI_DIR -and (Test-Path -PathType Container -LiteralPath $uiDir)) {
  $env:AUTOSKILL_UI_DIR = $uiDir
}

if (Test-Path -PathType Container -LiteralPath $vendorDir) {
  $nodeDir = Join-Path $vendorDir 'node'
  $nodeExe = Join-Path $nodeDir 'node.exe'
  if (Test-Path -PathType Leaf -LiteralPath $nodeExe) {
    if (-not $env:AUTOSKILL_NODE_BIN) { $env:AUTOSKILL_NODE_BIN = $nodeExe }
    $pwBinDir = Join-Path $bundleRoot 'node_modules\.bin'
    $env:PATH = "$nodeDir;$pwBinDir;$env:PATH"
  }
  $chromeExe = Join-Path $vendorDir 'chrome\chrome-win64\chrome.exe'
  if (-not $env:AUTOSKILL_BROWSER_PATH -and (Test-Path -PathType Leaf -LiteralPath $chromeExe)) {
    $env:AUTOSKILL_BROWSER_PATH = $chromeExe
  }
  $vendorBinDir = Join-Path $vendorDir 'bin'
  if (Test-Path -PathType Container -LiteralPath $vendorBinDir) {
    $env:PATH = "$vendorBinDir;$env:PATH"
  }
  $abExe = Join-Path $vendorBinDir 'agent-browser.exe'
  if (-not $env:AUTOSKILL_BROWSER_CLI_BIN -and (Test-Path -PathType Leaf -LiteralPath $abExe)) {
    $env:AUTOSKILL_BROWSER_CLI_BIN = $abExe
  }
  $marrowExe = Join-Path $bundleRoot 'marrow_run.exe'
  if (-not $env:AUTOSKILL_MARROW_BIN -and (Test-Path -PathType Leaf -LiteralPath $marrowExe)) {
    $env:AUTOSKILL_MARROW_BIN = $marrowExe
  }
}
if (-not $env:AUTOSKILL_BROWSER_CLI_BIN -and $env:APPDATA) {
  $npmAbExe = Join-Path $env:APPDATA 'npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe'
  if (Test-Path -PathType Leaf -LiteralPath $npmAbExe) {
    $env:AUTOSKILL_BROWSER_CLI_BIN = $npmAbExe
  }
}

$candidates = @()
if ($env:AUTOSKILL_BLOOD_BIN) { $candidates += $env:AUTOSKILL_BLOOD_BIN }
$candidates += (Join-Path $bundleRoot 'autoskill-blood.exe')
$candidates += (Join-Path $here 'autoskill-blood.exe')

foreach ($bin in $candidates) {
  if ($bin -and (Test-Path -PathType Leaf -LiteralPath $bin)) {
    & $bin @PassArgs
    exit $LASTEXITCODE
  }
}

$cmd = Get-Command autoskill-blood.exe -CommandType Application -ErrorAction SilentlyContinue
if ($cmd) {
  & $cmd.Source @PassArgs
  exit $LASTEXITCODE
}

$blood = Get-Command blood.exe -CommandType Application -ErrorAction SilentlyContinue
$bloodPath = if ($blood) { $blood.Source } else { $null }
if (-not $bloodPath -and $env:BLOOD_HOME) {
  foreach ($relative in 'bin\blood.exe', 'blood.exe') {
    $homeBlood = Join-Path $env:BLOOD_HOME $relative
    if (Test-Path -PathType Leaf -LiteralPath $homeBlood) { $bloodPath = $homeBlood; break }
  }
}
if ($bloodPath -and (Test-Path -PathType Leaf -LiteralPath (Join-Path $bundleRoot 'workspace.blood'))) {
  Set-Location -LiteralPath $bundleRoot
  & $bloodPath run autoskill_bin.main -- @PassArgs
  exit $LASTEXITCODE
}

[Console]::Error.WriteLine('{"error":"autoskill-blood.exe not found. Run from the extracted offline bundle or set AUTOSKILL_BLOOD_BIN."}')
exit 3
