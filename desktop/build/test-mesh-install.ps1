#Requires -Version 5.1
# Offline by default. -Package verifies a previously downloaded MSI without executing it.
param([string]$Package)
$ErrorActionPreference = 'Stop'
$target = Join-Path (Split-Path -Parent $PSScriptRoot) 'client\src-tauri\src\mesh\install.ps1'
$tokens = $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($target, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors -join ', ') }
# Load individual functions only. Never evaluate the production entry point.
function Get-FunctionSource([string]$Name) {
    $item = $ast.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name
    }, $false)
    if (!$item) { throw "Missing function: $Name" }
    return $item.Extent.Text
}
function Assert-Rejection([scriptblock]$Test, [string]$Pattern) {
    try { & $Test } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected rejection matching $Pattern"
}

. ([scriptblock]::Create((Get-FunctionSource Receive-MeshPackage)))
. ([scriptblock]::Create((Get-FunctionSource Assert-MeshPackage)))
. ([scriptblock]::Create((Get-FunctionSource Install-MeshPackage)))
$download = Get-FunctionSource Save-MeshPackage
if (!$download.Contains('$request.AllowAutoRedirect = $false') -or
    $download -cnotmatch "'https://pkgs\.tailscale\.com/stable/tailscale-setup-[0-9.]+-amd64\.msi'") {
    throw 'Expected the fixed Tailscale MSI URL and no redirection.'
}

if ($Package) {
    Assert-MeshPackage (Resolve-Path -LiteralPath $Package).Path
    Write-Output 'PASS: pinned MSI digest and trusted Tailscale signer.'
}
function Read-Response([int]$Code, [int]$Length, [int]$Size, [int]$Seconds = 0) {
    $stub = [pscustomobject]@{StatusCode=$Code; ContentLength=$Length; Size=$Size}
    $stub | Add-Member -MemberType ScriptMethod -Name GetResponseStream -Value {
        return [IO.MemoryStream]::new([byte[]]::new($this.Size))
    }
    $out = [IO.MemoryStream]::new()
    try {
        $clock = [pscustomobject]@{Elapsed=[TimeSpan]::FromSeconds($Seconds)}
        Receive-MeshPackage $stub $out 4 $clock
        if ($out.Length -ne 4) { throw 'Incorrect byte count.' }
    } finally { $out.Dispose() }
}
Read-Response 200 4 4
Read-Response 200 -1 4
Assert-Rejection { Read-Response 302 4 4 } 'Unexpected response'
Assert-Rejection { Read-Response 200 5 5 } 'Unexpected response'
Assert-Rejection { Read-Response 200 -1 5 } 'allowed size or time'
Assert-Rejection { Read-Response 200 -1 3 } 'Incomplete'
Assert-Rejection { Read-Response 200 -1 4 301 } 'allowed size or time'

# No privileged destination or network calls. All side effects are scoped to a fresh scratch directory.
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('relay-install-test-' + [Guid]::NewGuid().ToString('N'))
$source = (Get-FunctionSource Invoke-MeshInstall).Replace("[Environment]::GetFolderPath('ProgramFiles')", '$testRoot')
if (!$source.Contains('$programs = $testRoot')) { throw 'Could not isolate installation path.' }
. ([scriptblock]::Create($source))
function Get-Service { param($Name, $ErrorAction) if ($script:existing) { return @{Status='Stopped'} } }
function Start-Sleep { param($Milliseconds) }
function Save-MeshPackage([string]$Path) {
    $script:downloads++
    [IO.File]::WriteAllText($Path, 'inert mock')
}
function Get-FileHash { param($LiteralPath, $Algorithm) return @{Hash=$script:hash} }
function Get-AuthenticodeSignature {
    param($LiteralPath)
    return @{Status=$script:signature;SignerCertificate=@{Subject=$script:subject}}
}
function Start-Process {
    param($FilePath, $ArgumentList, $WindowStyle, [switch]$Wait, [switch]$PassThru)
    if ($FilePath -ne (Join-Path ([Environment]::GetFolderPath('System')) 'msiexec.exe') -or
        $ArgumentList -notmatch '^/i "[^"]+\.msi" /qn /norestart TS_NOLAUNCH=1$' -or
        $WindowStyle -ne 'Hidden' -or !$Wait -or !$PassThru) { throw 'Incorrect MSI options.' }
    $script:installs++
    return @{ExitCode=$script:code}
}
function Test-MeshInstallReady([string]$Cli) {
    return ($script:alreadyReady -or ($script:installs -ge 4 -and $script:serviceReady))
}

$script:installs = 0
$script:downloads = 0
$script:alreadyReady = $true
$script:existing = $false
$script:serviceReady = $false
$script:signature = 'Valid'
$script:subject = 'CN=Tailscale Inc., O=Tailscale Inc., L=Toronto, S=Ontario, C=CA'
$script:hash = 'changed'
$script:code = 0
$null = New-Item -ItemType Directory -Path $testRoot
try {
    Invoke-MeshInstall
    $script:alreadyReady = $false
    $script:existing = $true
    Assert-Rejection { Invoke-MeshInstall } 'existing Tailscale'
    if ($script:downloads -ne 0) { throw 'Must not reinstall an existing client.' }
    $script:existing = $false
    Assert-Rejection { Invoke-MeshInstall } 'integrity check failed'
    $script:hash = 'D1AC89D55BBC069F17EDC3B8F6CB5F22C279B91B39BEC9B6C3BDA0DE9E9AEB9D'
    $script:signature = 'NotSigned'
    Assert-Rejection { Invoke-MeshInstall } 'publisher verification failed'
    $script:signature = 'Valid'
    $script:subject = 'CN=Tailscale Inc., O=Fake Tailscale Inc., C=CA'
    Assert-Rejection { Invoke-MeshInstall } 'publisher verification failed'
    if ($script:installs) { throw 'Unverified package reached Windows Installer.' }
    $script:subject = 'CN=Tailscale Inc., O=Tailscale Inc., C=CA'
    $script:code = 3010
    Assert-Rejection { Invoke-MeshInstall } 'Restart Windows'
    $script:code = 1603
    Assert-Rejection { Invoke-MeshInstall } '1603'
    $script:code = 0
    Assert-Rejection { Invoke-MeshInstall } 'service is not ready'
    $script:serviceReady = $true
    Invoke-MeshInstall
    if ($script:installs -ne 4) { throw 'Unexpected installation count.' }
} finally {
    [IO.Directory]::Delete($testRoot, $false)
}
Write-Output 'PASS: offline download, publisher, staging, service and Windows Installer checks.'
