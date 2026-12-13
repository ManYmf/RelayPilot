#Requires -Version 5.1
# Supply -Package for a pinned ZIP check. No network, privilege or executable launch.
param([string]$Package)
$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot '..\client\src-tauri\src\mesh\standalone.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($target,[ref]$null,[ref]$errors)
if ($errors -or ($ast.EndBlock.Statements | Where-Object {
    $_ -isnot [Management.Automation.Language.FunctionDefinitionAst]
})) { throw 'Expected only standalone helper definitions.' }
. $target

function Assert-Rejection([scriptblock]$Test, [string]$Pattern) {
    try { & $Test } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected rejection matching $Pattern"
}

$root = Join-Path ([IO.Path]::GetTempPath()) ('relay-runtime-test-' + [Guid]::NewGuid().ToString('N'))
$standaloneDir = Join-Path $root 'runtime'
Assert-Rejection { Assert-MeshStandaloneLocation } 'Invalid standalone OpenSSH location'
function Assert-MeshStandaloneLocation {
    if ($standaloneDir -cne (Join-Path $root 'runtime')) { throw 'Unsafe test location' }
}
# Windows PowerShell can exercise the production ACL constructors in a
# temporary directory with the current non-elevated user as the owner.
if ($PSVersionTable.PSVersion.Major -eq 5) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $security = (Get-Command New-MeshRuntimeSecurity).Definition.Replace('O:BAD:P', "O:$($sid)D:P(A;;FA;;;$sid)")
    . ([scriptblock]::Create("function New-MeshRuntimeSecurity { $security }"))
} else {
    function New-MeshRuntimeDirectory($Path) { $null = [IO.Directory]::CreateDirectory($Path) }
    function New-MeshRuntimeFile($Path) { [IO.File]::Open($Path, 'CreateNew', 'Write', 'None') }
    function Assert-MeshRuntimeSecurity($Item) {}
}

function Write-MeshProgress($Phase,$Percent) {
    if ($Phase -ne 'standalone' -or ($null -ne $Percent -and $Percent -notin 0..100)) { throw 'Invalid download progress.' }
    $script:previous = $script:last
    $script:last = $Percent
}
function Get-MeshReleaseResponse([Uri]$Uri) {
    $script:requests++
    if ($Uri.Host -eq 'github.com' -and $script:redirect) {
        $response = [pscustomobject]@{ StatusCode=302; Headers=@{Location=$script:redirect} }
    } else {
        $response = [pscustomobject]@{ StatusCode=200; ContentLength=-1 }
        $response | Add-Member ScriptMethod GetResponseStream { [IO.MemoryStream]::new($script:bytes) }
    }
    $response | Add-Member ScriptMethod Dispose {}
    return $response
}
$script:bytes = [byte[]]::new(20)
foreach ($redirect in 'http://objects.githubusercontent.com/x','https://example.org/x','https://objects.githubusercontent.com:8000/x') {
    Assert-Rejection { Install-MeshStandalone } 'Unexpected standalone OpenSSH redirect'
}
$redirect = 'https://release-assets.githubusercontent.com/download'
Assert-Rejection { Install-MeshStandalone } 'Incomplete standalone OpenSSH'
$bytes = [byte[]]::new(6021394)
Assert-Rejection { Install-MeshStandalone } 'exceeded the allowed size'
$bytes = [byte[]]::new(6021393)
Assert-Rejection { Install-MeshStandalone } 'ZIP integrity check failed'
if ($previous -ne 100 -or $null -ne $last -or (Test-Path -LiteralPath $root)) {
    throw 'Expected progress reset after 100% and no staging before verification.'
}

$hashes = Get-MeshStandaloneManifest
if ($Package) {
    $bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $Package).Path)
} else {
    Add-Type -AssemblyName System.IO.Compression
    $memory = [IO.MemoryStream]::new()
    $zip = [IO.Compression.ZipArchive]::new($memory,'Create',$true)
    foreach ($name in @($hashes.Keys) + 'install-sshd.ps1') {
        $entry = $zip.CreateEntry("OpenSSH-Win64/$name").Open()
        $entry.WriteByte(1)
        $entry.Dispose()
        if ($hashes.ContainsKey($name)) { $hashes[$name] = '4BF5122F344554C53BDE2EBB8CD2B7E3D1600AD631C385A5D7CCE23C7785459A' }
    }
    $zip.Dispose()
    $bytes = $memory.ToArray()
    $memory.Dispose()
    function Get-MeshStandaloneManifest { return $script:hashes }
    function Receive-MeshStandaloneZip($Archive) { $Archive.Write($bytes, 0, $bytes.Length) }
    function Assert-MeshStandaloneZip($Archive) {}
}

$null = [IO.Directory]::CreateDirectory($root)
$extra = Join-Path $standaloneDir 'unexpected.dll'
try {
    function Get-AuthenticodeSignature($LiteralPath) {
        if (!$script:allowPublisher) { return @{Status='Valid';SignerCertificate=@{Subject='O=Fake Microsoft Corporation'}} }
        if ($Package) { return Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $LiteralPath }
        return @{Status='Valid';SignerCertificate=@{Subject='O=Microsoft Corporation'}}
    }
    Assert-Rejection { Install-MeshStandalone } 'publisher verification'
    if (Get-ChildItem -LiteralPath $root -Force) { throw 'Failed staging left files behind.' }
    $allowPublisher = $true
    Install-MeshStandalone
    $before = $requests
    Install-MeshStandalone
    if ($requests -ne $before) { throw 'Reusing verified files must not require a download.' }
    [IO.File]::WriteAllText($extra,'unknown')
    Assert-Rejection { Install-MeshStandalone } 'unexpected standalone OpenSSH files'
    if ([IO.File]::ReadAllText($extra) -ne 'unknown') { throw 'Unknown file modified.' }
    [IO.File]::Delete($extra)
    [IO.File]::AppendAllText((Join-Path $standaloneDir 'sshd-session.exe'),'changed')
    Assert-Rejection { Install-MeshStandalone } 'runtime integrity check failed'
} finally {
    if ([IO.Directory]::Exists($standaloneDir)) {
        foreach ($name in @($hashes.Keys) + 'unexpected.dll') { [IO.File]::Delete((Join-Path $standaloneDir $name)) }
        [IO.Directory]::Delete($standaloneDir, $false)
    }
    [IO.Directory]::Delete($root, $false)
}
Write-Output "PASS: standalone OpenSSH package, restricted redirects and runtime checks on PowerShell $($PSVersionTable.PSVersion)."
