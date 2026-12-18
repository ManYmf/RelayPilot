#Requires -Version 7.0
param([Parameter(Mandatory)][string]$Installer, [string]$SevenZip)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local-env.ps1"
if (!$SevenZip) {
    $SevenZip = @((Get-Command 7z.exe -ErrorAction SilentlyContinue).Source, "$env:ProgramFiles/7-Zip/7z.exe", "$env:ProgramFiles/NVIDIA Corporation/NVIDIA App/7z.exe") |
      Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
}
if (!$SevenZip) { throw 'Supply -SevenZip with a full NSIS-capable 7-Zip executable.' }
$archive = (Resolve-Path -LiteralPath $Installer).Path
$digest = (Get-FileHash -LiteralPath $archive).Hash
$out = Join-Path $cache "verify/$digest"
& $SevenZip x $archive "-o$out" -y | Out-Null
if ($LASTEXITCODE) { throw 'Installer extraction failed.' }
function ComparePayload([string]$Relative, [string]$Original) {
    $packed = Get-FileHash -LiteralPath (Join-Path $out $Relative)
    if ($packed.Hash -ne (Get-FileHash -LiteralPath $Original).Hash) { throw "Mismatched payload: $Relative" }
}
# Tauri stamps the NSIS executable, then restores the build output to the unbundled marker.
$compareExecutable = @"
const fs = require('node:fs')
const [build, bundle, recovery] = process.argv.slice(1).map(path => fs.readFileSync(path))
if (recovery.length < 1024 || !bundle.includes(recovery)) throw Error('Bundled SSH recovery service does not match the build')
const marker = Buffer.from('BUNDLE_TYPE_VAR_UNK')
const offset = build.indexOf(marker)
if (offset < 0 || build.indexOf(marker, offset + 1) !== -1) throw Error('Unexpected Tauri bundle marker')
build.write('NSS', offset + marker.length - 3, 'ascii')
if (!build.equals(bundle)) throw Error('Packaged executable differs from compiled executable beyond the NSIS bundle stamp')
"@
& node -e $compareExecutable "$env:CARGO_TARGET_DIR/release/RelayPilotDesk.exe" (Join-Path $out 'RelayPilotDesk.exe') "$env:CARGO_TARGET_DIR/release/relaypilot-mesh-recovery.exe"
if ($LASTEXITCODE) { throw 'Application executable verification failed' }
ComparePayload 'LICENSE.txt' "$project/client/LICENSE"
ComparePayload 'verge-mihomo.exe' "$project/upstream/relay-mihomo-x64.exe"
foreach ($core in 'verge-mihomo-alpha') {
    ComparePayload "$core.exe" "$cache/stock/$core.exe"
}
foreach ($tool in 'clash-verge-service','clash-verge-service-install','clash-verge-service-uninstall') {
    ComparePayload "resources/$tool.exe" "$env:CARGO_TARGET_DIR/release/$tool.exe"
}
foreach ($file in 'Country.mmdb','ASN.mmdb','geoip.dat','geosite.dat','enableLoopback.exe') {
    ComparePayload "resources/$file" "$cache/stock/resources/$file"
}
ComparePayload '$TEMP/MicrosoftEdgeWebview2Setup.exe' (Join-Path $cache 'stock/$TEMP/MicrosoftEdgeWebview2Setup.exe')
$helperFiles = Get-ChildItem -LiteralPath "$project/client/src-tauri/resources/relay-usage" -File -Recurse
foreach ($file in $helperFiles) {
    $relative = [IO.Path]::GetRelativePath("$project/client/src-tauri/resources/relay-usage", $file.FullName)
    ComparePayload "resources/relay-usage/$relative" $file.FullName
}
[PSCustomObject]@{ Installer=$archive; SHA256=$digest; Bytes=(Get-Item -LiteralPath $archive).Length; PayloadFilesChecked=(13 + $helperFiles.Count) }
