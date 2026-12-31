#Requires -Version 7.4
<#
.SYNOPSIS
  Build autoSkill\autoskill.exe (dev incremental by default) with real-time stage progress logs.
.EXAMPLE
  .\scripts\build-exe.ps1
  .\scripts\build-exe.ps1 -Jobs 6
  .\scripts\build-exe.ps1 -Out .\autoSkill\autoskill.exe -CleanFirst
#>
[CmdletBinding()]
param(
    [string]$Out = '',
    [int]$Jobs = 0,
    [ValidateSet('0','1','2','3')]
    [string]$Opt = '0',
    [switch]$CleanFirst,
    [switch]$Release
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not $Out) {
    $Out = Join-Path $repoRoot 'autoSkill\autoskill.exe'
} elseif (-not [IO.Path]::IsPathRooted($Out)) {
    $Out = Join-Path $repoRoot $Out
}

$bloodCmd = Get-Command blood -ErrorAction SilentlyContinue
$bloodBin = if ($bloodCmd) { $bloodCmd.Source } elseif ($env:BLOOD_HOME -and (Test-Path (Join-Path $env:BLOOD_HOME 'bin\blood.exe'))) { Join-Path $env:BLOOD_HOME 'bin\blood.exe' } else { throw '未找到 blood 编译器，请检查 PATH 或 BLOOD_HOME。' }

$os = Get-CimInstance Win32_OperatingSystem
$freeGb = [math]::Round($os.FreePhysicalMemory / 1MB, 1)
$totalGb = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
if ($Jobs -le 0) {
    if ($freeGb -lt 4.0) { $Jobs = 4 }
    elseif ($freeGb -lt 8.0) { $Jobs = 6 }
    else { $Jobs = [Math]::Min(8, [Environment]::ProcessorCount) }
}

$existingBlood = Get-Process -Name blood,clang,lld-link -ErrorAction SilentlyContinue
if ($existingBlood) {
    Write-Host "[警告] 检测到已有编译器进程在运行 ($($existingBlood.Name -join ', '))，可能触发缓存锁竞争。" -ForegroundColor Yellow
}

if ($CleanFirst -or (Test-Path -LiteralPath $Out)) {
    if (Test-Path -LiteralPath $Out) {
        Remove-Item -Force -LiteralPath $Out
    }
}

$cacheRoot = Join-Path $env:LOCALAPPDATA 'blood\cache'
function Get-BuildObjectCount {
    $total = 0
    $objs = Join-Path $cacheRoot 'objs'
    if (Test-Path -LiteralPath $objs) {
        $total += (Get-ChildItem -LiteralPath $objs -Filter '*.o' -ErrorAction SilentlyContinue | Measure-Object).Count
    }
    $wsDir = Join-Path $cacheRoot 'v1\ws'
    if (Test-Path -LiteralPath $wsDir) {
        $total += (Get-ChildItem -LiteralPath $wsDir -Recurse -Filter '*.o' -ErrorAction SilentlyContinue | Measure-Object).Count
    }
    return $total
}
$initialObjCount = Get-BuildObjectCount

$argsList = @('build', 'autoskill_bin.main')
if ($Release) {
    $argsList += @('--release')
} else {
    $argsList += @('--dev', '--opt', $Opt, '--lto', 'off')
}
$argsList += @('--self-profile', '-o', $Out)

Write-Host "=== autoSkill Blood 编译开始 ===" -ForegroundColor Cyan
Write-Host ("模式: {0} | BLOOD_JOBS={1} | 空闲内存: {2}/{3} GB | 输出: {4}" -f $(if ($Release) { 'release' } else { "dev -O$Opt lto=off" }), $Jobs, $freeGb, $totalGb, $Out)

$tmpOut = Join-Path ([IO.Path]::GetTempPath()) ("autoskill-build-out-" + [guid]::NewGuid().ToString('N') + ".log")
$tmpErr = Join-Path ([IO.Path]::GetTempPath()) ("autoskill-build-err-" + [guid]::NewGuid().ToString('N') + ".log")

$psi = [Diagnostics.ProcessStartInfo]::new($bloodBin)
$psi.WorkingDirectory = $repoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.Environment['BLOOD_JOBS'] = "$Jobs"
$psi.Environment['BLOOD_CPU'] = 'native'
foreach ($a in $argsList) { $psi.ArgumentList.Add($a) }

$sw = [Diagnostics.Stopwatch]::StartNew()
$proc = [Diagnostics.Process]::Start($psi)
$stdoutTask = $proc.StandardOutput.ReadToEndAsync()
$stderrTask = $proc.StandardError.ReadToEndAsync()

$lastStage = ''
try {
    while (-not $proc.WaitForExit(2000)) {
        $elapsed = [int][Math]::Floor($sw.Elapsed.TotalSeconds)
        $curObjCount = Get-BuildObjectCount
        $deltaObj = [Math]::Max(0, $curObjCount - $initialObjCount)

        $clangs = @(Get-Process -Name clang,clang-cl -ErrorAction SilentlyContinue)
        $linkers = @(Get-Process -Name lld-link,lld,link -ErrorAction SilentlyContinue)
        $bloods = @(Get-Process -Name blood -ErrorAction SilentlyContinue)
        $ramMb = [math]::Round((($bloods + $clangs + $linkers) | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 0)

        $stage = if ($linkers.Count -gt 0) {
            "链接可执行文件 (linker=$($linkers.Count))"
        } elseif ($clangs.Count -gt 0) {
            "LLVM 编译对象文件 (clang×$($clangs.Count), 新增 .o: +$deltaObj)"
        } elseif ($deltaObj -gt 0) {
            "汇总对象与准备链接 (新增 .o: +$deltaObj)"
        } else {
            "依赖分析 / 类型检查 / 代码生成"
        }
        $ts = "{0:00}:{1:00}" -f [int][Math]::Floor($elapsed / 60), ($elapsed % 60)
        Write-Host ("[{0}] 阶段: {1} | 活跃内存: {2} MB" -f $ts, $stage, $ramMb) -ForegroundColor DarkCyan
        $lastStage = $stage
    }
} finally {
    $sw.Stop()
}

$stdoutText = $stdoutTask.GetAwaiter().GetResult()
$stderrText = $stderrTask.GetAwaiter().GetResult()
$exitCode = $proc.ExitCode
$proc.Dispose()

if ($stderrText.Trim()) {
    Write-Host "`n--- 编译器诊断 / Self-Profile ---" -ForegroundColor Yellow
    $stderrText -split "`r?`n" | Select-Object -First 40 | ForEach-Object { Write-Host $_ }
}
if ($stdoutText.Trim()) {
    Write-Host "`n--- 编译器标准输出 ---" -ForegroundColor Gray
    Write-Host $stdoutText.Trim()
}

if ($exitCode -ne 0) {
    Write-Host ("`n[失败] 编译退出码={0}，总耗时={1:F2}s" -f $exitCode, $sw.Elapsed.TotalSeconds) -ForegroundColor Red
    exit $exitCode
}

$sizeMb = if (Test-Path -LiteralPath $Out) { [math]::Round((Get-Item -LiteralPath $Out).Length / 1MB, 2) } else { 0 }
$ver = & $Out version 2>&1
Write-Host ("`n[完成] 耗时 {0:F2}s | 产物: {1} ({2} MB)" -f $sw.Elapsed.TotalSeconds, $Out, $sizeMb) -ForegroundColor Green
Write-Host ("版本自检: {0}" -f ($ver -join ' ').Trim()) -ForegroundColor Green
Write-Host "提速提示: 如需进一步提速 1.5x-2.5x，可用管理员 PowerShell 将以下目录加入 Defender 排除项:" -ForegroundColor DarkGray
Write-Host "  Add-MpPreference -ExclusionPath '$env:LOCALAPPDATA\blood\cache','$repoRoot'" -ForegroundColor DarkGray
exit 0
