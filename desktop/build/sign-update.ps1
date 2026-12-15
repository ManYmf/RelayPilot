#Requires -Version 7.4
param(
    [Parameter(Mandatory)][string]$Notes,
    [string]$SigningKey = (Join-Path $env:USERPROFILE '.tauri/RelayPilot/release.key'),
    [string]$SevenZip,
    [switch]$Publish,
    [string]$Python = 'python'
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local-env.ps1"
$keyPath = (Resolve-Path -LiteralPath $SigningKey).Path
$client = Join-Path $project 'client'
$version = (Get-Content -LiteralPath "$client/src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json).version
$config = Get-Content -LiteralPath "$client/src-tauri/tauri.windows.conf.json" -Raw | ConvertFrom-Json
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $config.productName -cne 'RelayPilot' -or
    !$config.plugins.updater.requireSignedVersion -or
    (Get-Content -LiteralPath "$keyPath.pub" -Raw).Trim() -cne $config.plugins.updater.pubkey) {
    throw 'Expected the stable RelayPilot channel and the matching public key.'
}
$asset = "RelayPilot_$($version)_x64-setup.exe"
$source = Join-Path $env:CARGO_TARGET_DIR "release/bundle/nsis/$asset"
$checked = & "$PSScriptRoot/verify-package.ps1" -Installer $source -SevenZip $SevenZip
$executable = Get-Item -LiteralPath "$cache/verify/$($checked.SHA256)/RelayPilotDesk.exe"
if ($executable.VersionInfo.ProductVersion -cne $version) { throw 'The installer does not contain the requested version.' }

Push-Location $client
try {
    cargo build --locked --release -p clash-verge --example verify-update
    if ($LASTEXITCODE) { throw 'Could not build the release verifier.' }
    $out = New-Item -ItemType Directory -Path "$cache/release-$version" -Force
    $installer = Join-Path $out $asset
    Copy-Item -LiteralPath $source -Destination $installer -Force
    if ((Get-FileHash -LiteralPath $installer).Hash -ne $checked.SHA256) { throw 'Installer changed before signing.' }
    node node_modules/@tauri-apps/cli/tauri.js signer sign --private-key-path $keyPath --app-version $version $installer
    if ($LASTEXITCODE) { throw 'Signing failed.' }
    $update = [ordered]@{
        version = $version
        notes = $Notes
        pub_date = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
        platforms = @{
            'windows-x86_64' = @{
                signature = (Get-Content -LiteralPath "$installer.sig" -Raw).Trim()
                url = "https://github.com/ManYmf/RelayPilot/releases/download/v$version/$asset"
            }
        }
    }
    $update | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$out/latest.json" -Encoding utf8NoBOM
    & "$env:CARGO_TARGET_DIR/release/examples/verify-update.exe" $out.FullName
    if ($LASTEXITCODE) { throw 'Release verification failed.' }
    $checks = foreach ($name in @($asset, "$asset.sig", 'latest.json')) {
        $hash = (Get-FileHash -LiteralPath (Join-Path $out $name)).Hash.ToLowerInvariant()
        "$hash  $name"
    }
    $checks | Set-Content -LiteralPath "$out/SHA256SUMS.txt" -Encoding ascii
    Write-Output "Signed release ready in $out"
    $checks
} finally { Pop-Location }
if ($Publish) {
    & "$PSScriptRoot/publish.ps1" -Signed -Notes $Notes -SevenZip $SevenZip -Python $Python
}
