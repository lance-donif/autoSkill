# autoSkill Blood single-CLI entry point (Windows PowerShell).
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$PassArgs
)

if ($env:AUTOSKILL_BLOOD_BIN -and (Test-Path -PathType Leaf -LiteralPath $env:AUTOSKILL_BLOOD_BIN)) {
  & $env:AUTOSKILL_BLOOD_BIN @PassArgs
  exit $LASTEXITCODE
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$localExe = Join-Path $here 'autoskill-blood.exe'
if (Test-Path -PathType Leaf -LiteralPath $localExe) {
  & $localExe @PassArgs
  exit $LASTEXITCODE
}

$cmd = Get-Command autoskill-blood.exe -CommandType Application -ErrorAction SilentlyContinue
if ($cmd) {
  & $cmd.Source @PassArgs
  exit $LASTEXITCODE
}

[Console]::Error.WriteLine('{"error":"autoskill-blood.exe not found. Set AUTOSKILL_BLOOD_BIN or build with Blood on Windows (--target windows-x64)."}')
exit 3
