param([string]$Python = 'python')
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root "client/vendor/relay-usage"
$cache = Join-Path $root ".buildcache/relay-usage"
$target = Join-Path $root "client/src-tauri/resources"
& $Python -c "import PyInstaller,sys; assert sys.version_info[:2] == (3,14) and PyInstaller.__version__ == '6.22.3', 'Requires Python 3.14 and PyInstaller 6.22.3'"
if ($LASTEXITCODE) { throw "Install the RelayPilot Windows build prerequisites." }
New-Item -ItemType Directory -Force $cache | Out-Null
$env:PYINSTALLER_CONFIG_DIR = Join-Path $cache "pyinstaller-cache"
& $Python -m PyInstaller --clean --noconfirm --noupx --console --onedir --name relay-usage --specpath $cache --workpath (Join-Path $cache "work") --distpath $target --add-data "$(Join-Path $source 'third-party/public_suffix_list.dat'):third-party" (Join-Path $source "meter.py")
if ($LASTEXITCODE) { throw "RelayPilot usage helper build failed." }
$licenses = & $Python -c "import sys,pathlib,importlib.metadata as m;print(pathlib.Path(sys.base_prefix)/'LICENSE.txt');print(next(f.locate() for f in m.files('PyInstaller') if f.name=='COPYING.txt'))"
if ($LASTEXITCODE -or $licenses.Count -ne 2) { throw "Missing build licenses" }
Copy-Item -LiteralPath $licenses[0] (Join-Path $target "relay-usage/Python-LICENSE.txt")
Copy-Item -LiteralPath $licenses[1] (Join-Path $target "relay-usage/PyInstaller-COPYING.txt")
