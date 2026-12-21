# autoSkill entry point for Windows PowerShell. Everything it needs is inside this folder; nothing is downloaded.
$node = $null
$bundled = Join-Path $PSScriptRoot 'vendor\windows-x64\node\node.exe'
if (Test-Path $bundled) {
    $node = $bundled
} elseif ($env:AUTOSKILL_DEV_NODE) {
    $node = $env:AUTOSKILL_DEV_NODE
} elseif (Test-Path (Join-Path $PSScriptRoot '..\..\pnpm-lock.yaml')) {
    $found = Get-Command node -ErrorAction SilentlyContinue
    if ($found) {
        $node = $found.Source
    }
}
if (-not $node) {
    Write-Output '{"error": "bundled runtime not found under vendor\\windows-x64. Use the complete Windows offline package; nothing is downloaded."}'
    exit 3
}
if ($MyInvocation.ExpectingInput) {
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    [string]::Join("`n", @($input)) | & $node (Join-Path $PSScriptRoot 'app\autoskill\main.mts') @args
} else {
    & $node (Join-Path $PSScriptRoot 'app\autoskill\main.mts') @args
}
exit $LASTEXITCODE
