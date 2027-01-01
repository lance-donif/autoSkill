#Requires -Version 7.4
<#
.SYNOPSIS
  Tiered fast test runner for autoSkill (Blood + Node + optional real browser replay).
.DESCRIPTION
  -Tier L0 : Inner-loop (1-4s) — only runs Blood local tests / JS tests matching git-changed files.
  -Tier L1 : Smoke & integration (10-25s) — blood check + native 3-seed PBT + parallel pure JS tests + plugin/replay smoke.
  -Tier L2 : Full milestone gate — blood check + lint + full blood test + 50-seed native PBT + all Node tests.
.EXAMPLE
  .\scripts\test-fast.ps1 -Tier L0
  .\scripts\test-fast.ps1 -Tier L1 -WithBrowser
  .\scripts\test-fast.ps1 -Tier L2
#>
[CmdletBinding()]
param(
    [ValidateSet('L0','L1','L2')]
    [string]$Tier = 'L0',
    [switch]$WithBrowser,
    [int]$PbtSeeds = 1
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $repoRoot

$pureJsTests = @(
    'tests/api-model.test.mjs',
    'tests/dsh-formal.test.mjs',
    'tests/frontend-e2e-contract.test.mjs',
    'tests/frontend-model.test.mjs',
    'tests/navigation-model.test.mjs',
    'tests/skill.test.mjs',
    'tests/skills-formal.test.mjs',
    'tests/skills-model.test.mjs'
)

function Invoke-Timed([string]$Label, [scriptblock]$Action) {
    Write-Host "`n==> $Label" -ForegroundColor Cyan
    $sw = [Diagnostics.Stopwatch]::StartNew()
    & $Action
    $code = $LASTEXITCODE
    $sw.Stop()
    if ($code -ne 0) {
        Write-Host ("[FAIL] {0} (exit={1}, {2:F2}s)" -f $Label, $code, $sw.Elapsed.TotalSeconds) -ForegroundColor Red
        exit $code
    }
    Write-Host ("[PASS] {0} ({1:F2}s)" -f $Label, $sw.Elapsed.TotalSeconds) -ForegroundColor Green
}

$totalSw = [Diagnostics.Stopwatch]::StartNew()
try {
    if (-not $env:BLOOD_TEST_TIMEOUT_MS) {
        $env:BLOOD_TEST_TIMEOUT_MS = '30000'
    }
    $exePath = Join-Path $repoRoot 'autoSkill\autoskill.exe'
    if (-not (Test-Path -LiteralPath $exePath)) {
        $exePath = Join-Path $repoRoot 'autoskill-blood.exe'
    }
    if ((Test-Path -LiteralPath $exePath) -and -not $env:AUTOSKILL_BLOOD_BIN) {
        $env:AUTOSKILL_BLOOD_BIN = $exePath
    }

    if ($Tier -eq 'L0') {
        $changed = @(git status --porcelain | ForEach-Object {
            if ($_.Length -gt 3) { $_.Substring(3).Trim().Trim('"') }
        } | Where-Object { $_ })

        $changedBlood = @($changed | Where-Object { $_ -like 'cli/*.blood' -and (Test-Path -LiteralPath $_) })
        $changedPlugin = @($changed | Where-Object { $_ -like 'plugin/*' -or $_ -eq 'tests/plugin.test.mjs' -or $_ -eq 'tests/dsh-formal.test.mjs' })
        $changedSkills = @($changed | Where-Object { $_ -like 'autoSkill/*' -or $_ -like 'skills/*' -or $_ -like 'tests/skill*.test.mjs' })
        $changedFrontend = @($changed | Where-Object { $_ -like 'frontend/*' })

        if ($changedBlood.Count -gt 0) {
            Invoke-Timed "Blood 静态检查 + 局部单测 ($($changedBlood.Count) 文件)" {
                blood check
                if ($LASTEXITCODE -ne 0) { return }
                blood test --timeout 30 @changedBlood
            }
        }
        $jsTargets = @()
        if ($changedPlugin.Count -gt 0) { $jsTargets += @('tests/plugin.test.mjs', 'tests/dsh-formal.test.mjs') }
        if ($changedSkills.Count -gt 0) { $jsTargets += @('tests/skill.test.mjs', 'tests/skills-formal.test.mjs', 'tests/skills-model.test.mjs') }
        if ($changedFrontend.Count -gt 0) { $jsTargets += @('tests/frontend-e2e-contract.test.mjs', 'tests/frontend-model.test.mjs', 'tests/navigation-model.test.mjs') }
        $jsTargets = @($jsTargets | Select-Object -Unique)

        if ($jsTargets.Count -gt 0) {
            Invoke-Timed "Node 局部单测 ($($jsTargets.Count) 文件)" {
                node --test --test-concurrency=4 @jsTargets
            }
        }
        if ($changedBlood.Count -eq 0 -and $jsTargets.Count -eq 0) {
            Invoke-Timed "默认极速检查 (blood check + 核心 JS 契约)" {
                blood check
                if ($LASTEXITCODE -ne 0) { return }
                node --test --test-concurrency=4 tests/plugin.test.mjs tests/skill.test.mjs tests/skills-formal.test.mjs tests/dsh-formal.test.mjs
            }
        }
    }
    elseif ($Tier -eq 'L1') {
        Invoke-Timed "Blood 静态检查 (blood check)" { blood check }
        Invoke-Timed "Blood 原生属性冒烟 (native, seeds 0:$PbtSeeds)" {
            blood test --engine native --seeds "0:$PbtSeeds" -k 'pbt:'
        }
        Invoke-Timed "Node 纯 JS 契约与插件全量并行 ($($pureJsTests.Count + 1) 文件)" {
            node --test --test-concurrency=4 @pureJsTests tests/plugin.test.mjs
        }
        if (Test-Path -LiteralPath $exePath) {
            Invoke-Timed "Blood agent-browser 回放契约 (verify_ab_replay_tests)" {
                blood test --timeout 30 cli/verify_ab_replay_tests.blood
            }
            if ($WithBrowser) {
                Invoke-Timed "真实浏览器 + API 端到端回放 (verify-replay.ps1)" {
                    pwsh -NoProfile -File (Join-Path $repoRoot 'scripts\verify-replay.ps1') -Binary $exePath
                }
            }
        } else {
            Write-Host "[跳过] 未找到 autoskill-blood.exe，已跳过依赖二进制的回放冒烟。" -ForegroundColor Yellow
        }
    }
    else {
        Invoke-Timed "Blood 静态检查 (blood check)" { blood check }
        Invoke-Timed "Blood 代码规范 (blood lint)" { blood lint }
        Invoke-Timed "Blood 全量单元测试 (blood test)" { blood test --timeout 30 }
        Invoke-Timed "Blood 全量 50-seed 原生 PBT" { blood test --engine native --seeds 0:50 -k 'pbt:' }
        Invoke-Timed "Node 纯 JS 契约与插件并行" {
            node --test --test-concurrency=4 @pureJsTests tests/plugin.test.mjs
        }
        if ($WithBrowser -and (Test-Path -LiteralPath $exePath)) {
            Invoke-Timed "真实浏览器 + API 端到端回放 (verify-replay.ps1)" {
                pwsh -NoProfile -File (Join-Path $repoRoot 'scripts\verify-replay.ps1') -Binary $exePath
            }
        }
    }
} finally {
    $totalSw.Stop()
    Pop-Location
}

Write-Host ("`n=== Tier {0} 全部通过，总耗时 {1:F2}s ===" -f $Tier, $totalSw.Elapsed.TotalSeconds) -ForegroundColor Green
exit 0
