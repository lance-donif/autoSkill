#Requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string] $SkillDir)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Native Windows is required' }
$SkillDir = (Resolve-Path -LiteralPath $SkillDir).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("autoskill " + [guid]::NewGuid())
$old = $env:AUTOSKILL_BLOOD_BIN
try {
    New-Item -ItemType Directory -Path $root | Out-Null
    foreach ($leaf in 'autoskill-blood.exe','autoskill.ps1','autoskill.cmd') {
        Copy-Item -LiteralPath (Join-Path $SkillDir $leaf) -Destination $root
    }
    $env:AUTOSKILL_BLOOD_BIN = $null
    foreach ($shell in 'cmd.exe','powershell.exe','pwsh.exe') {
        foreach ($probe in @(@('version',0,'single-cli'), @('context',2,'usage:'), @('bad-command',2,'unknown command'))) {
            $start = [Diagnostics.ProcessStartInfo]::new($shell)
            $start.WorkingDirectory = $root
            $start.UseShellExecute = $false
            $start.RedirectStandardOutput = $true
            $flags = if ($shell -eq 'cmd.exe') { '/d','/c','autoskill.cmd' }
                else { '-NoProfile','-NonInteractive','-File','.\autoskill.ps1' }
            foreach ($arg in ($flags + $probe[0])) { $start.ArgumentList.Add($arg) }
            $child = [Diagnostics.Process]::Start($start)
            try {
                if (!$child.WaitForExit(30000)) { throw "timeout in $shell" }
                $out = $child.StandardOutput.ReadToEnd()
                if ($child.ExitCode -ne $probe[1] -or !$out.Contains($probe[2])) {
                    throw "$shell $($probe[0]) returned $($child.ExitCode) $out"
                }
            } finally {
                if (!$child.HasExited) { $child.Kill($true); $child.WaitForExit() }
                $child.Dispose()
            }
        }
        Write-Output "$shell launcher OK"
    }
    $bin = Join-Path $root 'autoskill-blood.exe'
    $data = Join-Path $root ('测试目录 ' + ('long-part\' * 26) + 'state')
    $start = [Diagnostics.ProcessStartInfo]::new($bin)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.Environment['AUTOSKILL_LOG'] = 'info'
    $start.Environment.Remove('AUTOSKILL_HOST_TOKEN') | Out-Null
    foreach ($arg in 'serve','0','2',$data) { $start.ArgumentList.Add($arg) }
    $server = [Diagnostics.Process]::Start($start)
    try {
        $line = $server.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(30)).GetAwaiter().GetResult()
        if ($line -notmatch '"port"\s*:\s*"?(\d+)') { throw "Bad start record $line" }
        $url = "http://127.0.0.1:$($Matches[1])/api/projects"
        $project = '{"id":"test","name":"sample","base_url":"https://example.org","environments":[{"id":"qa","name":"QA","base_url":"https://qa.example.org"}]}'
        $opts = @{TimeoutSec=20;ContentType='application/json';DisableKeepAlive=$true;NoProxy=$true}
        $created = Invoke-RestMethod @opts -Method Post -Uri $url -Body $project
        if (!$created.ok) { throw "create project failed" }
        $read = Invoke-RestMethod @opts -Method Get -Uri $url
        if ($read.items[0].active_environment_id -ne 'qa') { throw "wrong environment" }
        if (!$server.WaitForExit(30000) -or $server.ExitCode) { throw "server failed to exit cleanly" }
    } finally {
        if (!$server.HasExited) { $server.Kill($true); $server.WaitForExit() }
        $server.Dispose()
    }
    $json = & $bin context test $data
    if ($LASTEXITCODE -or ($json | ConvertFrom-Json).environment_id -ne 'qa') { throw "database round-trip failed" }
    Write-Output 'Windows long path, Unicode, bsqlite restart OK'
} finally {
    $env:AUTOSKILL_BLOOD_BIN = $old
    if (Test-Path -LiteralPath $root) { Remove-Item -Recurse -Force -LiteralPath $root }
}
