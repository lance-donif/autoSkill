#Requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string] $SkillDir)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Native Windows is required' }
$SkillDir = (Resolve-Path -LiteralPath $SkillDir).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ("autoskill " + [guid]::NewGuid())
$old = $env:AUTOSKILL_BLOOD_BIN
$oldPort = $env:AUTOSKILL_PORT
$oldToken = $env:AUTOSKILL_HOST_TOKEN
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
    foreach ($arg in 'serve','0','9',$data) { $start.ArgumentList.Add($arg) }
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
        $env:AUTOSKILL_PORT = $Matches[1]
        $env:AUTOSKILL_HOST_TOKEN = $null
        $cmd = Join-Path $root 'autoskill.cmd'
        $ps = Join-Path $root 'autoskill.ps1'
        $rec = & $ps record start rec test first 'Unicode 录制'
        if ($LASTEXITCODE -or ($rec | ConvertFrom-Json).status -ne 'recording') { throw 'record start failed' }
        $step = & $cmd record step rec reload
        if ($LASTEXITCODE -or ($step | ConvertFrom-Json).steps -ne 1) { throw 'record step failed' }
        $undo = & $cmd record undo rec
        if ($LASTEXITCODE -or ($undo | ConvertFrom-Json).remaining -ne 0) { throw 'record undo failed' }
        $step = & $ps record step rec assert_visible role button
        if ($LASTEXITCODE -or ($step | ConvertFrom-Json).steps -ne 1) { throw 'record assertion failed' }
        $result = & $ps record stop rec
        if ($LASTEXITCODE) { throw 'record stop failed' }
        $script = ($result | ConvertFrom-Json).script
        if (!$script.Contains('Unicode 录制') -or !$script.Contains('getByRole("button")') -or $script.Contains('page.reload')) {
            throw 'generated script differs from recorded steps'
        }
        $again = & $ps record finish rec
        if ($LASTEXITCODE -or ($again | ConvertFrom-Json).script -cne $script) { throw 'record finish is not idempotent' }
        $status = & $ps record status test
        if ($LASTEXITCODE -or ($status | ConvertFrom-Json).items[0].status -ne 'finalized') { throw 'record status failed' }
        Write-Output 'Windows record CLI over loopback OK'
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
    $env:AUTOSKILL_PORT = $oldPort
    $env:AUTOSKILL_HOST_TOKEN = $oldToken
    if (Test-Path -LiteralPath $root) { Remove-Item -Recurse -Force -LiteralPath $root }
}
