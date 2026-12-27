#Requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string] $Binary)
$ErrorActionPreference = 'Stop'
# A failed assertion must exit 1. Check each native exit code explicitly.
$PSNativeCommandUseErrorActionPreference = $false
$bin = (Resolve-Path -LiteralPath $Binary).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("autoSkill replay 录制 " + [guid]::NewGuid())
$old = @{}
foreach ($key in 'AUTOSKILL_BROWSER_PATH','AUTOSKILL_HOST_TOKEN','AUTOSKILL_PORT') {
    $old[$key] = [Environment]::GetEnvironmentVariable($key)
}
function Invoke-VerifiedCli([int]$ExpectedCode, [string[]]$Argv) {
    $raw = & $bin @Argv
    if ($LASTEXITCODE -ne $ExpectedCode) { throw "Unexpected exit $LASTEXITCODE for $($Argv[0]) $raw" }
    $raw | ConvertFrom-Json
}
try {
    # The standalone artifact has no node_modules. Verify the one archive from the repo lock.
    $repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
    $version = (Get-Content (Join-Path $repo 'package.json') -Raw | ConvertFrom-Json).dependencies.'playwright-core'
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Expected a pinned playwright-core" }
    $lock = Get-Content (Join-Path $repo 'pnpm-lock.yaml') -Raw
    $pattern = '(?m)^  playwright-core@' + [regex]::Escape($version) + ':\s+resolution: \{integrity: sha512-([^}]+)\}'
    if ($lock -notmatch $pattern) { throw 'Missing playwright-core integrity' }
    $digest = $Matches[1]
    $modules = Join-Path $root 'node_modules'
    New-Item -ItemType Directory -Path $modules -Force | Out-Null
    $tgz = Join-Path $root 'playwright-core.tgz'
    Invoke-WebRequest -Uri "https://registry.npmjs.org/playwright-core/-/playwright-core-$version.tgz" -OutFile $tgz -TimeoutSec 60
    $actual = [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes($tgz)))
    if ($actual -cne $digest) { throw 'Unexpected playwright-core archive' }
    $archive = [IO.Compression.GZipStream]::new([IO.File]::OpenRead($tgz), [IO.Compression.CompressionMode]::Decompress)
    try { [System.Formats.Tar.TarFile]::ExtractToDirectory($archive, $modules, $false) }
    finally { $archive.Dispose() }
    Rename-Item -LiteralPath (Join-Path $modules 'package') -NewName 'playwright-core'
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
    $env:AUTOSKILL_HOST_TOKEN = [guid]::NewGuid().ToString('N')
    $start = [Diagnostics.ProcessStartInfo]::new($bin)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.Environment['AUTOSKILL_LOG'] = 'info'
    foreach ($arg in 'serve','0','0',(Join-Path $root 'data')) { $start.ArgumentList.Add($arg) }
    Push-Location $root
    try {
        $server = [Diagnostics.Process]::Start($start)
        try {
            $line = $server.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(30)).GetAwaiter().GetResult()
            if ($line -notmatch '"port"\s*:\s*"?(\d+)') { throw 'No listening port' }
            $env:AUTOSKILL_PORT = $Matches[1]
            $url = "http://127.0.0.1:$env:AUTOSKILL_PORT/api/status"
            foreach ($case in 'positive','negative') {
                $needle = if ($case -eq 'positive') { 'bsqlite_native' } else { 'missing-value-negative-control' }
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
            $runs = Invoke-RestMethod -NoProxy -DisableKeepAlive -TimeoutSec 15 -Uri "http://127.0.0.1:$env:AUTOSKILL_PORT/api/runs?project_id=demo"
            if ($runs.total -ne 2 -or ($runs.items | Where-Object id -eq 'good').status -ne 'passed' -or
                ($runs.items | Where-Object id -eq 'bad').status -ne 'failed') { throw 'Persisted verdicts differ' }
            Write-Output "Browser replay OK (playwright-core $version, positive + negative, persisted)"
        } finally {
            if (!$server.HasExited) { $server.Kill($true); $server.WaitForExit() }
            $server.Dispose()
        }
    } finally { Pop-Location }
} finally {
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key, $old[$key]) }
    if (Test-Path -LiteralPath $root) { Remove-Item -Recurse -Force -LiteralPath $root }
}
# The last native process is the negative control (expected exit 1).
# Only reach this point after both verdicts, persisted results and cleanup passed.
exit 0
