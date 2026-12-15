#Requires -Version 7.4
param([string]$TestBinary, [string]$ManifestTool)

$ErrorActionPreference = 'Stop'
$desktop = Split-Path -Parent $PSScriptRoot
if ($TestBinary) { $TestBinary = (Resolve-Path -LiteralPath $TestBinary).Path }
if (!$ManifestTool) {
    $ManifestTool = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\mt.exe" |
        Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1 -ExpandProperty FullName
}
if (!$ManifestTool) { throw 'Install the Windows SDK or pass -ManifestTool with the path to mt.exe.' }
& "$PSHOME/pwsh.exe" -NoProfile -NonInteractive -File "$desktop/mesh-tools/Test-MeshOffline.ps1"
if ($LASTEXITCODE) { throw 'Mesh tool tests failed.' }

foreach ($test in @(
    'test-network-observation.ps1','test-components.ps1','test-component-ssh.ps1','test-ssh-updates.ps1',
    'test-component-extension.ps1','test-component-packages.ps1','test-mesh-install.ps1',
    'test-managed-ssh.ps1','test-standalone.ps1'
)) {
    & "$env:SystemRoot/System32/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -NonInteractive -File "$PSScriptRoot/$test"
    if ($LASTEXITCODE) { throw "Offline component test failed: $test" }
}

# Run in a dedicated PowerShell process so the build environment stays local to the test.
. "$PSScriptRoot/local-env.ps1"
Set-Location "$desktop/client"
if (!$TestBinary) {
    $artifacts = cargo test -p clash-verge --locked --release --lib --no-run --message-format=json-render-diagnostics
    if ($LASTEXITCODE) { throw 'Could not build the Windows library tests.' }
    $TestBinary = $artifacts | ForEach-Object { $_ | ConvertFrom-Json } |
        Where-Object { $_.target.name -eq 'app_lib' -and $_.profile.test -and $_.executable } |
        Select-Object -Last 1 -ExpandProperty executable
    if (!$TestBinary) { throw 'Cargo did not report the app_lib test executable.' }
}
$qa = New-Item -ItemType Directory -Path "$cache/test-mesh-$([guid]::NewGuid().ToString('N'))"
$copy = Join-Path $qa.FullName 'mesh-tests.exe'
$manifest = Join-Path $qa.FullName 'controls.manifest'
Copy-Item -LiteralPath $TestBinary -Destination $copy
# Cargo's test harness does not inherit the Tauri executable's Common Controls v6 manifest.
@"
<?xml version="1.0" encoding="utf-8"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="RelayPilotLibTests" processorArchitecture="amd64" version="1.0.0.0" type="win32" />
  <dependency><dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*" /></dependentAssembly></dependency>
</assembly>
"@ | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
& $ManifestTool -nologo -manifest $manifest "-outputresource:$copy;#1"
if ($LASTEXITCODE) { throw 'Could not prepare the isolated test executable.' }
foreach ($name in 'APPDATA','LOCALAPPDATA','TEMP','TMP') {
    $dir = New-Item -ItemType Directory -Path (Join-Path $qa.FullName $name)
    [Environment]::SetEnvironmentVariable($name, $dir.FullName, 'Process')
}
Set-Location src-tauri
& $copy 'network::' 'components::' 'mesh::' 'campus::' 'enhance::use_tun_tests::'
if ($LASTEXITCODE) { throw 'Mesh integration tests failed.' }
