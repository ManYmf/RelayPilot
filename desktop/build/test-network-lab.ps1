#Requires -Version 7.4
param(
    [switch]$Online,
    [switch]$Rebuild,
    [string]$ToolchainCache,
    [string]$Python = 'python.exe'
)

$ErrorActionPreference = 'Stop'
$desktop = Split-Path -Parent $PSScriptRoot
$client = Join-Path $desktop 'client'
$cache = Join-Path $desktop '.buildcache'
$lab = Join-Path $cache 'network-lab'
$bin = Join-Path $lab 'bin'
$runner = Join-Path $client 'scripts/network-lab.py'
$sidecar = Join-Path $client 'src-tauri/sidecar/verge-mihomo-x86_64-pc-windows-msvc.exe'
$tests = Join-Path $bin 'rp-lab-tests.exe'
$core = Join-Path $bin 'rp-lab-core.exe'
$manifest = Join-Path $bin 'build.json'
$version = (Get-Content -LiteralPath "$client/src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json).version
if ($version -notlike '4.*') { throw 'This lab requires a RelayPilot 4.x worktree.' }
if (!(Test-Path -LiteralPath $sidecar -PathType Leaf)) { throw 'Missing the bundled x64 sidecar from build/setup.ps1.' }
$null = New-Item -ItemType Directory -Force -Path $bin
$Python = (Get-Command $Python -CommandType Application | Select-Object -First 1).Source
& $Python -I -B -c 'import psutil, win32api, win32job, win32process'
if ($LASTEXITCODE) { throw 'Use a Windows Python with pywin32 and psutil.' }

function Get-LabInputs {
    $items = @(Get-ChildItem -LiteralPath "$client/src-tauri/src" -File -Recurse -Filter '*.rs')
    $items += Get-Item -LiteralPath "$client/Cargo.lock","$client/Cargo.toml","$client/src-tauri/Cargo.toml","$client/src-tauri/build.rs"
    $lines = foreach ($item in ($items | Sort-Object FullName)) {
        $item.FullName.Substring($client.Length) + '=' + (Get-FileHash -LiteralPath $item.FullName).Hash
    }
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($lines -join [char]10))))
}

function Build-LabTests {
    $mt = Get-ChildItem -Path "$([Environment]::GetFolderPath('ProgramFilesX86'))/Windows Kits/10/bin/*/x64/mt.exe" |
        Sort-Object { [version]$_.Directory.Parent.Name } | Select-Object -Last 1 -ExpandProperty FullName
    if (!$mt) { throw 'The Windows SDK manifest tool is required to prepare the test binary.' }
    # Run local-env in a separate process. Its environment must never leak into the user's shell.
    $artifacts = & "$PSHOME/pwsh.exe" -NoProfile -NonInteractive -Command {
        param($desktop, $toolchain)
        $ErrorActionPreference = 'Stop'
        . "$desktop/build/local-env.ps1"
        if ($toolchain) {
            $env:RUSTUP_HOME = Join-Path $toolchain 'rustup'
            $env:CARGO_HOME = Join-Path $toolchain 'cargo'
            $env:PATH = (Join-Path $toolchain 'bin') + ';' + $env:PATH
        }
        Set-Location -LiteralPath "$desktop/client"
        $env:CARGO_NET_OFFLINE = 'true'
        $env:CARGO_BUILD_JOBS = '4'
        cargo test --config 'profile.release.package.clash-verge.opt-level=0' --offline --locked --release --lib -p clash-verge --no-run --message-format=json-render-diagnostics |
            Where-Object { $_ -match '"executable":"[^"]+' } |
            ForEach-Object { $_ | ConvertFrom-Json } |
            Where-Object { $_.target.name -eq 'app_lib' -and $_.profile.test -and $_.executable } |
            Select-Object -Last 1 -ExpandProperty executable
        exit $LASTEXITCODE
    } -Args $desktop,$ToolchainCache
    if ($LASTEXITCODE -or !$artifacts -or (Split-Path -Parent $artifacts) -ne (Join-Path $cache 'target\release\deps')) {
        throw 'Offline build failed or Cargo did not return a local app_lib test executable.'
    }
    $controls = Get-ChildItem -Path "$cache/target/release/build/clash-verge-*/out/windows-test-manifest.xml" |
        Sort-Object LastWriteTimeUtc | Select-Object -Last 1 -ExpandProperty FullName
    if (!$controls) { throw 'Missing common controls manifest.' }
    Copy-Item -LiteralPath $artifacts -Destination $tests -Force
    & $mt -nologo -manifest $controls "-outputresource:$tests;#1"
    if ($LASTEXITCODE) { throw 'Test manifest embedding failed.' }
    Copy-Item -LiteralPath $sidecar -Destination $core -Force
    [ordered]@{ version = $version; inputs = Get-LabInputs; tests = (Get-FileHash -LiteralPath $tests).Hash
        core = (Get-FileHash -LiteralPath $core).Hash } | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
}

function Read-NetworkState {
    $sample = & "$PSScriptRoot/network-lab-state.ps1" | ConvertFrom-Json -AsHashtable
    if ($sample.Count -ne 8) { throw 'Incomplete network baseline.' }
    return $sample
}

if ($Rebuild -or !(Test-Path -LiteralPath $manifest)) { Build-LabTests }
$built = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
if ($built.version -ne $version -or $built.inputs -ne (Get-LabInputs) -or
    $built.tests -ne (Get-FileHash -LiteralPath $tests).Hash -or
    $built.core -ne (Get-FileHash -LiteralPath $core).Hash -or
    $built.core -ne (Get-FileHash -LiteralPath $sidecar).Hash) {
    throw 'The lab build or its inputs changed. Prepare again with -Rebuild.'
}
$before = Read-NetworkState
$phases = @('loopback')
if ($Online) { $phases += 'online' }
$run = Join-Path $lab ("run-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $run
$report = [ordered]@{
    version = $version
    startedUtc = [DateTime]::UtcNow.ToString('o')
    checkedHostState = @($before.Keys)
    phases = [ordered]@{}
}
Write-Host "RelayPilot $version | $run"
foreach ($phase in $phases) {
    try {
        $before | ConvertTo-Json -Compress | & $Python -I -B $runner $run $phase "$PSHOME/pwsh.exe"
        if ($LASTEXITCODE) { throw "Lab phase failed: $phase" }
    } finally {
        $current = Read-NetworkState
        $changed = @($before.Keys | Where-Object { $before[$_] -ne $current[$_] })
        if ($changed) { throw "Host state changed during the run. Stopping without restoring or changing it. Check: $($changed -join ', ')." }
        Write-Host "PASS host state unchanged ($($before.Keys -join ', '))"
    }
    $report.phases[$phase] = Get-Content -LiteralPath (Join-Path $run "$phase.json") -Raw | ConvertFrom-Json -AsHashtable
    $report.phases[$phase]['hostMatchedDuringAndAfter'] = $true
    $report.completedUtc = [DateTime]::UtcNow.ToString('o')
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $run 'report.json') -Encoding utf8NoBOM
}
