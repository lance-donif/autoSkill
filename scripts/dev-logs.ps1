#Requires -Version 7.4
<#
.SYNOPSIS
  One-click local debug log viewer for autoSkill (Blood server + worker + DSH plugin).
.EXAMPLE
  .\scripts\dev-logs.ps1
  .\scripts\dev-logs.ps1 -Follow
  .\scripts\dev-logs.ps1 -ErrorsOnly -Tail 100
#>
[CmdletBinding()]
param(
    [string]$DataDir = $(if ($env:AUTOSKILL_DATA_DIR) { $env:AUTOSKILL_DATA_DIR } else { Join-Path ([IO.Path]::GetTempPath()) 'autoskill-blood-data' }),
    [int]$Tail = 60,
    [switch]$Follow,
    [switch]$ErrorsOnly,
    [switch]$IncludeDsh
)

$ErrorActionPreference = 'Stop'
$logDir = Join-Path $DataDir 'logs'
$serverLog = Join-Path $logDir 'autoskill-server.jsonl'
$dshOpsLog = Join-Path $env:APPDATA '@deepseek-ai\dsh-desktop\plugin-operations\operations.jsonl'

Write-Host "=== autoSkill 本地调试日志 ===" -ForegroundColor Cyan
Write-Host "数据目录  : $DataDir"
Write-Host "服务端日志: $serverLog"
if ($IncludeDsh -or (Test-Path -LiteralPath $dshOpsLog)) {
    Write-Host "DSH 插件志: $dshOpsLog"
}

function Format-LogLine([string]$line) {
    if ([string]::IsNullOrWhiteSpace($line)) { return $null }
    try {
        $obj = $line | ConvertFrom-Json -ErrorAction Stop
        $lvl = if ($obj.level) { "$($obj.level)".ToUpper() } else { 'INFO' }
        if ($ErrorsOnly -and $lvl -notin @('ERROR', 'WARN')) { return $null }
        $ts = if ($obj.ts) { $obj.ts } else { '' }
        $src = if ($obj.stream) { $obj.stream } elseif ($obj.event) { $obj.event } else { 'srv' }
        $msg = if ($obj.msg) { $obj.msg } else { $line }
        return "[$ts] [$lvl] [$src] $msg"
    } catch {
        if ($ErrorsOnly -and $line -notmatch '(?i)error|warn|fail|panic|timeout|exception|401|403|500|503') {
            return $null
        }
        return $line
    }
}

if ($IncludeDsh -and (Test-Path -LiteralPath $dshOpsLog)) {
    Write-Host "`n--- DSH 最近插件操作 (last 10) ---" -ForegroundColor Yellow
    Get-Content -LiteralPath $dshOpsLog -Tail 10 -Encoding UTF8 | ForEach-Object { Write-Host $_ }
}

if (-not (Test-Path -LiteralPath $serverLog)) {
    Write-Host "`n[提示] 尚未生成 $serverLog。" -ForegroundColor Yellow
    Write-Host "可能原因：DSH 尚未重启加载新版插件，或尚未通过插件启动 autoskill-blood。"
    if (-not $Follow) { exit 0 }
    Write-Host "等待日志文件创建中 (Ctrl+C 退出)..." -ForegroundColor DarkGray
    while (-not (Test-Path -LiteralPath $serverLog)) { Start-Sleep -Milliseconds 500 }
}

Write-Host "`n--- autoskill-server.jsonl (tail $Tail) ---" -ForegroundColor Green
if ($Follow) {
    Get-Content -LiteralPath $serverLog -Tail $Tail -Wait -Encoding UTF8 | ForEach-Object {
        $fmt = Format-LogLine $_
        if ($null -ne $fmt) {
            $color = if ($fmt -match '\[ERROR\]') { 'Red' } elseif ($fmt -match '\[WARN\]') { 'Yellow' } else { 'Gray' }
            Write-Host $fmt -ForegroundColor $color
        }
    }
} else {
    Get-Content -LiteralPath $serverLog -Tail $Tail -Encoding UTF8 | ForEach-Object {
        $fmt = Format-LogLine $_
        if ($null -ne $fmt) {
            $color = if ($fmt -match '\[ERROR\]') { 'Red' } elseif ($fmt -match '\[WARN\]') { 'Yellow' } else { 'Gray' }
            Write-Host $fmt -ForegroundColor $color
        }
    }
}
