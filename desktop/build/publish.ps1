#Requires -Version 7.4
[CmdletBinding(DefaultParameterSetName = 'Release')]
param(
    [Parameter(ParameterSetName = 'Release')][string]$Notes = '',
    [Parameter(ParameterSetName = 'Release')][switch]$Signed,
    [Parameter(ParameterSetName = 'Release')][Alias('WhatIf')][switch]$DryRun,
    [Parameter(ParameterSetName = 'Release')][string]$SevenZip,
    [Parameter(Mandatory, ParameterSetName = 'Verify')][switch]$VerifyOnly,
    [string]$Python = 'python'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local-env.ps1"
$client = Join-Path $project 'client'
$arguments = @('-X', 'utf8', "$PSScriptRoot/publish_release.py")
if ($PSCmdlet.ParameterSetName -eq 'Verify') {
    $arguments += '--verify-only'
} else {
    $version = (Get-Content -LiteralPath "$client/src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Only stable Windows builds can become Latest.' }
    $source = Join-Path $env:CARGO_TARGET_DIR "release/bundle/nsis/RelayPilot_$($version)_x64-setup.exe"
    $checked = & "$PSScriptRoot/verify-package.ps1" -Installer $source -SevenZip $SevenZip
    $executable = Get-Item -LiteralPath "$cache/verify/$($checked.SHA256)/RelayPilotDesk.exe"
    if ($executable.VersionInfo.ProductVersion -cne $version) { throw 'Installer version mismatch.' }
    Write-Host "Verified $($checked.PayloadFilesChecked) installer files, SHA-256 $($checked.SHA256)"
    $arguments += @("--installer-sha=$($checked.SHA256)", "--notes=$Notes")
    if ($DryRun) { $arguments += '--dry-run' }
    if ($Signed) { $arguments += '--signed' }
}
Push-Location $client
try {
    cargo build --locked --release -p clash-verge --example verify-update
    if ($LASTEXITCODE) { throw 'Could not build the release verifier.' }
} finally { Pop-Location }
& $Python @arguments
if ($LASTEXITCODE) { throw 'Release checks or publication failed. See the error above.' }
