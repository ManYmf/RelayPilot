#Requires -Version 7.0
param([string]$SevenZip, [switch]$Offline)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/local-env.ps1"
function Download([string]$Url, [string]$File, [string]$Sha256) {
    if ((Test-Path -LiteralPath $File) -and (Get-FileHash -LiteralPath $File).Hash -eq $Sha256) { return }
    if ($Offline) { throw "Missing or incorrect offline archive: $File" }
    & curl.exe --fail --location --silent --show-error --retry 3 $Url -o "$File.part"
    if ($LASTEXITCODE -or (Get-FileHash -LiteralPath "$File.part").Hash -ne $Sha256) { throw "Download or checksum failed: $File" }
    Move-Item -LiteralPath "$File.part" -Destination $File -Force
}
function Extract([string]$Archive, [string]$Directory, [string[]]$Extra = @()) {
    New-Item -ItemType Directory -Force $Directory | Out-Null
    & tar.exe -xf $Archive -C $Directory @Extra
    if ($LASTEXITCODE) { throw "Could not extract: $Archive" }
}
$downloads = "$cache/downloads"
$bin = "$cache/bin"
New-Item -ItemType Directory -Force $downloads,$bin,"$project/upstream","$cache/logs" | Out-Null
Download 'https://static.rust-lang.org/rustup/archive/1.29.3/x86_64-pc-windows-msvc/rustup-init.exe' "$bin/rustup.exe" '38027D51D69A5D05493627A0634DBEA52D6CD793C8F072D2373D3F4163EEC7DB'
foreach ($tool in @('cargo','rustc','rustdoc','rustfmt','cargo-clippy')) {
    if (!(Test-Path "$bin/$tool.exe")) { New-Item -ItemType HardLink -Path "$bin/$tool.exe" -Target "$bin/rustup.exe" | Out-Null }
}
if ($Offline) {
    & "$bin/rustup.exe" run 1.99.1 rustc --version
} else {
    & "$bin/rustup.exe" toolchain install 1.99.1 --profile minimal --component rustfmt --component clippy --no-self-update
}
if ($LASTEXITCODE) { throw 'Rust toolchain installation failed' }
Download 'https://nodejs.org/dist/v26.13.0/node-v26.13.0-win-x64.zip' "$downloads/node.zip" 'DCC60D59A0746999F99064A01C020445D54D84228C691CDBF25B49AC3B59150A'
if (!(Test-Path "$cache/node-v26.13.0-win-x64/node.exe")) { Extract "$downloads/node.zip" $cache }
Download 'https://registry.npmjs.org/@pnpm/exe.win32-x64/-/exe.win32-x64-12.16.1.tgz' "$downloads/pnpm-x64.tgz" '04A36B60E6F2B1D28247D695BD80496316CE30362CA1D5091FC2F0B05F077FD4'
if (!(Test-Path "$bin/pnpm.exe")) { Extract "$downloads/pnpm-x64.tgz" $bin @('--strip-components=1','package/pnpm.exe') }

$release = 'Clash.Verge_2.5.10_x64-setup.exe'
Download "https://github.com/clash-verge-rev/clash-verge-rev/releases/download/v2.5.10/$release" "$project/upstream/$release" '929DA9303B643B80CE309AB29F618E37A5562F515D1FA55EBF5B86C822504450'
if (!$SevenZip) {
    $SevenZip = @((Get-Command 7z.exe -ErrorAction SilentlyContinue).Source, "$env:ProgramFiles/7-Zip/7z.exe", "$env:ProgramFiles/NVIDIA Corporation/NVIDIA App/7z.exe") |
      Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
}
if (!$SevenZip) { throw 'Supply -SevenZip with the path to a full 7-Zip executable supporting NSIS.' }
$stock = "$cache/stock"
& $SevenZip x "$project/upstream/$release" "-o$stock" -y | Out-Null
if ($LASTEXITCODE) { throw 'Could not extract upstream components' }
$src = "$project/client/src-tauri"
New-Item -ItemType Directory -Force "$src/resources","$src/sidecar" | Out-Null
foreach ($file in 'Country.mmdb','ASN.mmdb','geoip.dat','geosite.dat','enableLoopback.exe') {
    Copy-Item -LiteralPath "$stock/resources/$file" -Destination "$src/resources/$file" -Force
}
foreach ($core in 'verge-mihomo','verge-mihomo-alpha') {
    Copy-Item -LiteralPath "$stock/$core.exe" -Destination "$src/sidecar/$core-x86_64-pc-windows-msvc.exe" -Force
}

$tauri = "$env:CARGO_TARGET_DIR/.tauri"
Download 'https://raw.githubusercontent.com/tauri-apps/tauri/tauri-cli-v2.12.3/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi' "$downloads/tauri-2.12.3.nsi" '8AE02C66F8ADB4A0D15D97F984FBACD2B44262D8A4D03FEFAF6177F67F7008E5'
Download 'https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip' "$downloads/nsis.zip" 'BA63DFFC4410EE89193E1CB5A41989991BD77C61068DA17E3156D136B7B0B3D8'
if (!(Test-Path "$tauri/NSIS/makensis.exe")) {
    Extract "$downloads/nsis.zip" $tauri
    Rename-Item -LiteralPath "$tauri/nsis-3.13" -NewName 'NSIS'
}
$pluginDir = "$tauri/NSIS/Plugins/x86-unicode/additional"
New-Item -ItemType Directory -Force $pluginDir | Out-Null
Copy-Item -LiteralPath (Join-Path $stock '$PLUGINSDIR/nsis_tauri_utils.dll') -Destination $pluginDir -Force
Copy-Item -LiteralPath (Join-Path $stock '$TEMP/MicrosoftEdgeWebview2Setup.exe') -Destination $tauri -Force
Push-Location "$project/client"
try {
    if ($Offline) { pnpm install --offline --frozen-lockfile } else { pnpm install --frozen-lockfile }
    if ($LASTEXITCODE) { throw 'pnpm install failed' }
} finally { Pop-Location }
