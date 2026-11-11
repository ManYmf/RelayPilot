param(
    [string]$Python = "python",
    [string]$Mihomo = (Join-Path $PSScriptRoot "Windows\runtime\mihomo.exe")
)
$ErrorActionPreference = "Stop"
$source = $PSScriptRoot
$corePath = (Resolve-Path -LiteralPath $Mihomo).Path
$expected = "1CFF3D87F91D73DE76892A92081642EAB7B22EA3586287BFAAEDF5F4EF465A24"
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $corePath).Hash -ne $expected) {
    throw "Provide the pinned Mihomo Windows x64 build listed in third-party/Mihomo.txt."
}
$staging = Join-Path ([IO.Path]::GetTempPath()) ("relaypilot-build-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $staging | Out-Null
$suffixList = Join-Path $source "third-party\public_suffix_list.dat"
& $Python -m PyInstaller --noconfirm --onedir --windowed --noupx --name RelayPilot --add-data "${suffixList}:third-party" --specpath $staging --distpath (Join-Path $staging "dist") --workpath (Join-Path $staging "work") (Join-Path $source "app.py")
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed." }
$bundle = Join-Path $staging "dist\RelayPilot"
$runtime = New-Item -ItemType Directory -Path (Join-Path $bundle "runtime")
Copy-Item -LiteralPath $corePath -Destination (Join-Path $runtime "mihomo.exe")
foreach ($name in @("Mihomo-LICENSE.txt", "Mihomo.txt", "mihomo-upstream.zip", "mihomo-site-usage.patch", "rebuild-mihomo.ps1", "Country.mmdb", "DB-IP.txt")) {
    Copy-Item -LiteralPath (Join-Path $source "third-party\$name") -Destination $runtime
}
$geoHash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $runtime "Country.mmdb")).Hash
if ($geoHash -ne "145CE5DFB812D8DE28547E6289BB5C5F8B3DF2F1DEA21D324D5B575E0431311F") {
    throw "Unexpected bundled DB-IP Country Lite database."
}
Copy-Item -LiteralPath (Join-Path $source "使用说明.md") -Destination $bundle
$licenseDir = New-Item -ItemType Directory -Path (Join-Path $bundle "licenses")
$licensePaths = & $Python -c "import importlib.metadata as m, pathlib, sys; print(pathlib.Path(sys.base_prefix) / 'LICENSE.txt'); print(next(f.locate() for f in m.files('PyYAML') if f.name == 'LICENSE')); print(next(f.locate() for f in m.files('PyInstaller') if f.name == 'COPYING.txt'))"
if ($LASTEXITCODE -ne 0 -or $licensePaths.Count -ne 3) { throw "Could not locate the Python runtime licenses." }
$licenseNames = @("Python.txt", "PyYAML.txt", "PyInstaller.txt")
for ($i = 0; $i -lt $licensePaths.Count; $i++) {
    Copy-Item -LiteralPath $licensePaths[$i] -Destination (Join-Path $licenseDir $licenseNames[$i])
}
$dest = Join-Path $source "Windows"
$buildId = [guid]::NewGuid().ToString("N")
$pending = Join-Path $source (".publish-" + $buildId)
$backup = Join-Path $source (".previous-" + $buildId)
$basePath = (Get-Item -LiteralPath $source).FullName
foreach ($target in @($dest, $pending, $backup)) {
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($target)) -ne $basePath) { throw "Unexpected publish location." }
}
if (Test-Path -LiteralPath $dest) {
    if ((Get-Item -LiteralPath $dest).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Windows output is a link." }
    $inUse = Get-Process -Name RelayPilot,mihomo -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($dest + '\', [StringComparison]::OrdinalIgnoreCase) }
    if ($inUse) { throw "Close the running RelayPilot client or its tests before publishing." }
}
Copy-Item -LiteralPath $bundle -Destination $pending -Recurse
if (Test-Path -LiteralPath $dest) {
    Rename-Item -LiteralPath $dest -NewName ([IO.Path]::GetFileName($backup))
}
try {
    Rename-Item -LiteralPath $pending -NewName "Windows"
} catch {
    if ((Test-Path -LiteralPath $backup) -and !(Test-Path -LiteralPath $dest)) {
        Rename-Item -LiteralPath $backup -NewName "Windows"
    }
    throw
}
if (Test-Path -LiteralPath $backup) {
    $old = Get-Item -LiteralPath $backup
    if ($old.Parent.FullName -eq $basePath -and $old.Name -eq (".previous-" + $buildId) -and !($old.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $old.FullName -Force -Recurse
    }
}
$built = Get-Item -LiteralPath $staging
$tmpRoot = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
if ($built.Parent.FullName.TrimEnd('\') -eq $tmpRoot -and $built.Name -match '^relaypilot-build-[a-f0-9]{32}$' -and !($built.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Remove-Item -LiteralPath $built.FullName -Recurse -Force
}
Write-Output (Join-Path $dest "RelayPilot.exe")
