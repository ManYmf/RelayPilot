#Requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$Offline,
    [string]$Python = 'python',
    [switch]$Publish,
    [Alias('WhatIf')][switch]$DryRun,
    [string]$Notes = '',
    [string]$SevenZip
)
if ($Offline -and ($Publish -or $DryRun)) { throw 'Use publish.ps1 when back online to publish an offline build.' }
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local-env.ps1"
if ($Offline) { $env:CARGO_NET_OFFLINE = "true" }
& "$PSScriptRoot/installer-template.ps1"
$meterCore = Join-Path $project 'upstream/relay-mihomo-x64.exe'
if (!(Test-Path -LiteralPath $meterCore)) {
    & "$project/client/vendor/relay-mihomo/rebuild-mihomo.ps1" -Output $meterCore
}
if ((Get-FileHash -LiteralPath $meterCore).Hash -ne '1CFF3D87F91D73DE76892A92081642EAB7B22EA3586287BFAAEDF5F4EF465A24') {
    throw 'Unexpected metered Mihomo binary'
}
Copy-Item -LiteralPath $meterCore -Destination "$project/client/src-tauri/sidecar/verge-mihomo-x86_64-pc-windows-msvc.exe" -Force
& "$project/build/relay-usage.ps1" -Python $Python
Push-Location "$project/client"
try {
    $tools = @('clash-verge-service','clash-verge-service-install','clash-verge-service-uninstall')
    cargo build --locked --release --manifest-path vendor/policydesk-service/Cargo.toml --features standalone,client --bin $tools[0] --bin $tools[1] --bin $tools[2]
    if ($LASTEXITCODE) { throw 'RelayPilot service build failed' }
    foreach ($tool in $tools) {
        Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR/release/$tool.exe" -Destination "src-tauri/resources/$tool.exe" -Force
    }
    cargo build --locked --release -p relaypilot-mesh-recovery
    if ($LASTEXITCODE) { throw 'SSH recovery helper build failed' }
    Copy-Item -LiteralPath "$env:CARGO_TARGET_DIR/release/relaypilot-mesh-recovery.exe" -Destination "src-tauri/sidecar/mesh-recovery.exe" -Force
    pnpm exec tauri build --ci --bundles nsis --features mesh-recovery -- --locked
    if ($LASTEXITCODE) { throw 'RelayPilot build failed' }
    $version = (Get-Content -Raw -LiteralPath 'src-tauri/tauri.conf.json' | ConvertFrom-Json).version
    $product = (Get-Content -Raw -LiteralPath 'src-tauri/tauri.windows.conf.json' | ConvertFrom-Json).productName
    Get-FileHash -LiteralPath "$env:CARGO_TARGET_DIR/release/bundle/nsis/${product}_${version}_x64-setup.exe"
} finally { Pop-Location }
if ($Publish -or $DryRun) {
    & "$PSScriptRoot/publish.ps1" -DryRun:$DryRun -Notes $Notes -SevenZip $SevenZip -Python $Python
}
