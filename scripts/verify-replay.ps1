#Requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string] $Binary)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$bin = (Resolve-Path -LiteralPath $Binary).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("autoSkill replay 录制 " + [guid]::NewGuid())
$old = @{}
foreach ($key in 'AUTOSKILL_BROWSER_CLI_BIN','AUTOSKILL_BROWSER_PATH','AUTOSKILL_DATA_DIR','AUTOSKILL_HOST_TOKEN','AUTOSKILL_PORT','AUTOSKILL_PW_BIN') {
    $old[$key] = [Environment]::GetEnvironmentVariable($key)
}
function Invoke-VerifiedCli([int]$ExpectedCode, [string[]]$Argv) {
    $raw = & $bin @Argv
    if ($LASTEXITCODE -ne $ExpectedCode) { throw "Unexpected exit $LASTEXITCODE for $($Argv[0]) $raw" }
    $raw | ConvertFrom-Json
}
try {
    $repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    if (!$env:AUTOSKILL_BROWSER_CLI_BIN -and !$env:AUTOSKILL_PW_BIN) {
        $localAb = if ($IsWindows) { Join-Path $repo 'vendor/win-x64/bin/agent-browser.exe' } else { Join-Path $repo 'vendor/linux-x64/bin/agent-browser' }
        if (Test-Path -LiteralPath $localAb) {
            $env:AUTOSKILL_BROWSER_CLI_BIN = $localAb
        } else {
            $cmd = Get-Command agent-browser -ErrorAction Stop
            $env:AUTOSKILL_BROWSER_CLI_BIN = $cmd.Source
        }
    }
    if (!$env:AUTOSKILL_BROWSER_PATH) {
        if ($IsWindows) {
            $candidates = foreach ($base in $env:ProgramFiles,${env:ProgramFiles(x86)},$env:LOCALAPPDATA) {
                if ($base) {
                    Join-Path $base 'Google/Chrome/Application/chrome.exe'
                    Join-Path $base 'Microsoft/Edge/Application/msedge.exe'
                }
            }
            $env:AUTOSKILL_BROWSER_PATH = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        } else {
            $env:AUTOSKILL_BROWSER_PATH = (Get-Command google-chrome,chromium -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        }
    }
    if (!$env:AUTOSKILL_BROWSER_PATH) { throw 'No browser found. Set AUTOSKILL_BROWSER_PATH.' }
    $env:AUTOSKILL_DATA_DIR = Join-Path $root 'data'
    [IO.Directory]::CreateDirectory($env:AUTOSKILL_DATA_DIR) | Out-Null
    $env:AUTOSKILL_HOST_TOKEN = [guid]::NewGuid().ToString('N')
    $start = [Diagnostics.ProcessStartInfo]::new($bin)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    foreach ($arg in 'serve','0','0',$env:AUTOSKILL_DATA_DIR) { $start.ArgumentList.Add($arg) }
    Push-Location $root
    try {
        $server = [Diagnostics.Process]::Start($start)
        try {
            $line = $server.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(30)).GetAwaiter().GetResult()
            if ($line -notmatch '"port"\s*:\s*"?(\d+)') { throw 'No listening port' }
            $port = $Matches[1]
            $url = "http://127.0.0.1:$port/api/status"
            $null = Invoke-VerifiedCli 0 @('project','add','demo','Demo',"http://127.0.0.1:$port")
            foreach ($case in 'positive','negative') {
                $needle = if ($case -eq 'positive') { 'bsqlite' } else { 'missing-value-negative-control' }
                $null = Invoke-VerifiedCli 0 @('record','start',$case,'demo',$case,'录制')
                $null = Invoke-VerifiedCli 0 @('record','step',$case,'goto',$url)
                $null = Invoke-VerifiedCli 0 @('record','step',$case,'assert_text','css','body',$needle)
                $null = Invoke-VerifiedCli 0 @('record','finish',$case)
            }
            $pass = Invoke-VerifiedCli 0 @('replay','demo','positive','good')
            $fail = Invoke-VerifiedCli 1 @('replay','demo','negative','bad')
            if ($pass.status -ne 'passed' -or $fail.status -ne 'failed' -or $fail.reason -ne 'assert_text_failed') {
                throw "Unexpected replay verdicts"
            }
            $null = Invoke-VerifiedCli 0 @('case','add-api','demo','api_pos','API positive','GET',$url,'200','bsqlite')
            $apiPass = Invoke-VerifiedCli 0 @('replay','demo','api_pos','api_good')
            if ($apiPass.status -ne 'passed') { throw "Unexpected API replay verdict" }
            $runs = Invoke-RestMethod -NoProxy -DisableKeepAlive -TimeoutSec 15 -Uri "http://127.0.0.1:$port/api/runs?project_id=demo"
            if ($runs.total -ne 3 -or ($runs.items | Where-Object id -eq 'good').status -ne 'passed' -or
                ($runs.items | Where-Object id -eq 'bad').status -ne 'failed' -or
                ($runs.items | Where-Object id -eq 'api_good').status -ne 'passed') { throw 'Persisted verdicts differ' }
            Write-Output "Browser + API replay OK (direct bsqlite + agent-browser, persisted)"
        } finally {
            if (!$server.HasExited) { $server.Kill($true); $server.WaitForExit() }
            $server.Dispose()
        }
    } finally { Pop-Location }
} finally {
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key, $old[$key]) }
    if (Test-Path -LiteralPath $root) { Remove-Item -Recurse -Force -LiteralPath $root }
}
exit 0
