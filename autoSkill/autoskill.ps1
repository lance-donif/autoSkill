# autoSkill Blood single-CLI entry point (Windows PowerShell).
# Works both inside a standalone autoSkill/ skill folder and inside the source repository.
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$PassArgs
)

$skillDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $skillDir '..'))
$hooklessPy = Join-Path $skillDir 'scripts\autoskill-hookless-runtime.py'

if (-not $env:AUTOSKILL_ROOT) { $env:AUTOSKILL_ROOT = $skillDir }
if (-not $env:AUTOSKILL_UI_DIR) {
  $skillUi = Join-Path $skillDir 'frontend'
  $repoUi = Join-Path $repoRoot 'frontend'
  if (Test-Path -PathType Container -LiteralPath $skillUi) {
    $env:AUTOSKILL_UI_DIR = $skillUi
  } elseif (Test-Path -PathType Container -LiteralPath $repoUi) {
    $env:AUTOSKILL_UI_DIR = $repoUi
  }
}

$vendorDir = Join-Path $skillDir 'vendor\win-x64'
if (-not (Test-Path -PathType Container -LiteralPath $vendorDir)) {
  $vendorDir = Join-Path $repoRoot 'vendor\win-x64'
}

if (Test-Path -PathType Container -LiteralPath $vendorDir) {
  $nodeDir = Join-Path $vendorDir 'node'
  $nodeExe = Join-Path $nodeDir 'node.exe'
  if (Test-Path -PathType Leaf -LiteralPath $nodeExe) {
    if (-not $env:AUTOSKILL_NODE_BIN) { $env:AUTOSKILL_NODE_BIN = $nodeExe }
    $env:PATH = "$nodeDir;$env:PATH"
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
}
if (-not $env:AUTOSKILL_MARROW_BIN) {
  foreach ($marrowExe in (Join-Path $skillDir 'marrow_run.exe'), (Join-Path $repoRoot 'marrow_run.exe')) {
    if (Test-Path -PathType Leaf -LiteralPath $marrowExe) {
      $env:AUTOSKILL_MARROW_BIN = $marrowExe
      break
    }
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
$candidates += (Join-Path $skillDir 'autoskill-blood.exe')
$candidates += (Join-Path $repoRoot 'autoskill-blood.exe')

$nativeBin = $null
foreach ($bin in $candidates) {
  if ($bin -and (Test-Path -PathType Leaf -LiteralPath $bin)) {
    $nativeBin = $bin
    break
  }
}
if (-not $nativeBin) {
  $cmd = Get-Command autoskill-blood.exe -CommandType Application -ErrorAction SilentlyContinue
  if ($cmd) { $nativeBin = $cmd.Source }
}

# Detect G3-R2-10 v4 hookless invocations.
$verb = ''
$subverb = ''
$skipNext = $false
$hasModeOrGate = $false
$hasSeal = $false
foreach ($arg in $PassArgs) {
  if ($skipNext) { $skipNext = $false; continue }
  if ($arg -eq '--data-dir' -or $arg -eq '--cookie') { $skipNext = $true; continue }
  if ($arg -like '--data-dir=*' -or $arg -like '--cookie=*') { continue }
  if ($arg -eq '--mode' -or $arg -like '--mode=*' -or $arg -eq '--gate' -or $arg -like '--gate=*') { $hasModeOrGate = $true }
  if ($arg -eq '--seal' -or $arg -like '--seal=*' -or $arg -eq '--verify-seal' -or $arg -like '--verify-seal=*') { $hasSeal = $true }
  if (-not $arg.StartsWith('-')) {
    if (-not $verb) { $verb = $arg } elseif (-not $subverb) { $subverb = $arg }
  }
}

$useHookless = $false
switch ($verb) {
  'locator-lock' { $useHookless = $true }
  'trie-plan' { $useHookless = $true }
  'trie-autopilot' { $useHookless = $true }
  'case' { if ($subverb -eq 'lint-ast') { $useHookless = $true } }
  'replay' { if ($hasModeOrGate) { $useHookless = $true } }
  'report' { if ($hasSeal) { $useHookless = $true } }
  'doctor' { if (-not $nativeBin -and $env:AUTOSKILL_FORCE_BLOOD -ne '1') { $useHookless = $true } }
  'project' { if ($subverb -eq 'add' -and -not $nativeBin -and $env:AUTOSKILL_FORCE_BLOOD -ne '1') { $useHookless = $true } }
}

if ($useHookless -and (Test-Path -PathType Leaf -LiteralPath $hooklessPy)) {
  $py = Get-Command python -CommandType Application -ErrorAction SilentlyContinue
  if (-not $py) { $py = Get-Command python3 -CommandType Application -ErrorAction SilentlyContinue }
  if ($py) {
    & $py.Source $hooklessPy @PassArgs
    exit $LASTEXITCODE
  }
}

if ($nativeBin) {
  & $nativeBin @PassArgs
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
if ($bloodPath -and (Test-Path -PathType Leaf -LiteralPath (Join-Path $repoRoot 'workspace.blood'))) {
  Set-Location -LiteralPath $repoRoot
  & $bloodPath run autoskill_bin.main -- @PassArgs
  exit $LASTEXITCODE
}

[Console]::Error.WriteLine('{"error":"autoskill-blood.exe not found. Run from the extracted autoSkill folder or set AUTOSKILL_BLOOD_BIN."}')
exit 3
