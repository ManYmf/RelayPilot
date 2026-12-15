#Requires -Version 5.1
# Parse only function definitions. WinGet and the aTrust entry points are never executed.
$ErrorActionPreference = 'Stop'
$directory = Join-Path $PSScriptRoot '..\client\src-tauri\src\components'
foreach ($file in 'package.ps1','campus.ps1','campus-remove.ps1') {
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $directory $file),[ref]$null,[ref]$errors)
    if ($errors) { throw $errors[0].Message }
    foreach ($statement in $ast.EndBlock.Statements) {
        if ($statement -isnot [Management.Automation.Language.FunctionDefinitionAst]) { continue }
        $source = $statement.Extent.Text.Replace('Start-Process','Start-FixtureSetup').
            Replace("[Environment]::GetFolderPath('LocalApplicationData')",'$fixture')
        if ($statement.Name -eq 'Invoke-CampusInstaller' -and
            (!$source.Contains('Start-FixtureSetup') -or !$source.Contains('$local = $fixture'))) {
            throw 'Could not isolate the installer test.'
        }
        . ([scriptblock]::Create($source))
    }
}

function Assert-Rejection([scriptblock]$Test, [string]$Pattern) {
    try { $null = & $Test } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected rejection matching $Pattern"
}
function Assert-Equal($Expected, $Actual) {
    if ($Actual -is [array] -or $Expected -cne $Actual) { throw "Expected $Expected, got $Actual." }
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('relay-package-test-' + [guid]::NewGuid().ToString('N'))
$cli = Join-Path $fixture 'winget.exe'
$installer = Join-Path $fixture 'fixture.exe'
$pkg = @{ PackageFamilyName='Microsoft.DesktopAppInstaller_8wekyb3d8bbwe';IsDevelopmentMode=$false
    SignatureKind='Store';InstallLocation=$fixture }
$db = @{status='Valid';subject='CN=Microsoft Corporation, O=Microsoft Corporation, C=US';starts=0;exit=1602}
function Get-AppxPackage($Name,$PackageTypeFilter,$ErrorAction) {
    if ($Name -ne 'Microsoft.DesktopAppInstaller' -or $PackageTypeFilter -ne 'Main') { throw 'Unexpected app identity.' }
    return $pkg
}
function Get-AuthenticodeSignature($LiteralPath) {
    if ($LiteralPath -ne $cli -and !$LiteralPath.StartsWith("$fixture\RelayPilot-aTrust-")) {
        throw 'Unexpected signature target.'
    }
    return @{Status=$db.status;SignerCertificate=@{Subject=$db.subject}}
}
Assert-Equal $cli (Get-PackageTool)
$pkg.PackageFamilyName='Other.AppInstaller_8wekyb3d8bbwe'
Assert-Rejection { Get-PackageTool } 'Untrusted'
$pkg.PackageFamilyName='Microsoft.DesktopAppInstaller_8wekyb3d8bbwe'
$pkg.IsDevelopmentMode=$true
Assert-Rejection { Get-PackageTool } 'Untrusted'
$pkg.IsDevelopmentMode=$false
$db.status='NotSigned'
Assert-Rejection { Get-PackageTool } 'verification failed'
$db.status='Valid'
$db.subject='O=Fake Microsoft Corporation'
Assert-Rejection { Get-PackageTool } 'verification failed'

$userExe = 'C:\Users\test\VS Code\Code.exe'
$machineExe = 'C:\Program Files\Microsoft VS Code\Code.exe'
function Get-ChildItem($LiteralPath,$ErrorAction) {
    if ($LiteralPath.StartsWith('HKCU:')) {
        if ($db.noUser) { throw [Management.Automation.ItemNotFoundException]::new() }
        $editor=$userExe
    } elseif ($LiteralPath.StartsWith('HKLM:')) { $editor=$machineExe }
    else { throw 'Unexpected registry query.' }
    $item = [pscustomobject]@{
        PSChildName='{11111111-1111-1111-1111-111111111111}_is1'
        InstallLocation=[IO.Path]::GetDirectoryName($editor)
        Publisher='Microsoft Corporation'
        DisplayName='Microsoft Visual Studio Code'
    }
    $item | Add-Member ScriptMethod GetValue { param($n) $this.$n }
    return $item
}

$code = '--id Microsoft.VisualStudioCode --exact --source winget --scope'
$tailscale = '--id Tailscale.Tailscale --exact --source winget --scope machine --interactive'
Assert-Equal "install $code user --interactive" ((Get-PackageArguments code install '') -join ' ')
Assert-Equal "upgrade $code user --interactive" ((Get-PackageArguments code update $userExe) -join ' ')
$db.noUser = $true
Assert-Equal "uninstall $code machine --interactive" ((Get-PackageArguments code uninstall $machineExe) -join ' ')
Assert-Equal "upgrade $tailscale" ((Get-PackageArguments tailscale update '') -join ' ')
Assert-Equal "uninstall $tailscale" ((Get-PackageArguments tailscale uninstall '') -join ' ')
Assert-Rejection { Get-PackageArguments code update 'C:\Portable\Code.exe' } 'Cannot match'
Assert-Rejection { Get-PackageArguments code install $userExe } 'already present'
Assert-Rejection { Get-PackageArguments tailscale install '' } 'verified Tailscale installer'
Assert-Rejection { Get-PackageArguments arbitrary install '' } 'Unsupported package'
Assert-Rejection { Get-PackageArguments code 'install --force' '' } 'Unsupported package action'
Assert-Equal '"completed"' (Get-PackageResult install 0)
Assert-Equal '"cancelled"' (Get-PackageResult uninstall 1602)
Assert-Equal '"restartRequired"' (Get-PackageResult upgrade 3010)
Assert-Equal '"upToDate"' (Get-PackageResult upgrade -1978335189)
foreach ($verb in 'install','uninstall') {
    Assert-Rejection { Get-PackageResult $verb -1978335189 } 'Package operation failed'
}

function Get-Item($LiteralPath,[switch]$Force) {
    if ($LiteralPath -eq $installer) {
        return @{FullName=$installer;Length=5;Attributes=$db.attributes;PSIsContainer=$false}
    }
    if (!$LiteralPath.StartsWith("$fixture\RelayPilot-aTrust-")) { throw 'Unexpected metadata target.' }
    return @{VersionInfo=@{ProductName='aTrust';OriginalFilename=$db.original
        ProductVersion=$db.version;FileVersion=$db.fileVersion}}
}
function Start-FixtureSetup($FilePath,$WorkingDirectory,[switch]$Wait,[switch]$PassThru,$ErrorAction) {
    if (!$Wait -or !$PassThru -or !$WorkingDirectory.StartsWith("$fixture\RelayPilot-aTrust-") -or
        $FilePath -cne (Join-Path $WorkingDirectory $db.expectedName) -or [IO.File]::ReadAllText($FilePath) -ne 'inert') {
        throw 'Installer must run only from its isolated staging directory.'
    }
    $db.starts++
    return @{ExitCode=$db.exit}
}
[void][IO.Directory]::CreateDirectory($fixture)
try {
    [IO.File]::WriteAllText($installer,'inert')
    foreach ($path in 'setup.exe','\\server\share\setup.exe','C:\tools\setup.msi') {
        Assert-Rejection { Invoke-CampusInstaller $path } 'Select a local executable'
    }
    $db.attributes=[IO.FileAttributes]::ReparsePoint
    Assert-Rejection { Invoke-CampusInstaller $installer } 'Invalid installer'
    $db.attributes=[IO.FileAttributes]::Normal
    $db.original='aTrustSetup.exe'
    $db.subject='CN=Unknown, O=Fake Sangfor Technologies Inc., C=CN'
    Assert-Rejection { Invoke-CampusInstaller $installer } 'publisher'
    $db.status='NotSigned'
    $db.subject='CN=Sangfor, O=Sangfor Technologies Inc., C=CN'
    Assert-Rejection { Invoke-CampusInstaller $installer } 'publisher'
    $db.status='Valid'
    $db.original='aTrustTray.exe'
    Assert-Rejection { Invoke-CampusInstaller $installer } 'product installer'
    Assert-Equal 0 $db.starts
    $db.original='aTrustSetup.exe'
    $db.expectedName='aTrustSetup.exe'
    Assert-Equal '"cancelled"' (Invoke-CampusInstaller $installer)
    $db.exit=0
    Assert-Equal '"completed"' (Invoke-CampusInstaller $installer -Update -Current '2.0.0')
    $db.version='2.1.10'
    Assert-Equal '"upToDate"' (Invoke-CampusInstaller $installer -Update -Current '2.1.10.0')

    $db.expectedName = [regex]::Unescape('\u5357\u4eac\u5927\u5b66') + '[https@vpn.nju.edu.cn@443].exe'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Current '2.1.10' } 'RELAY_CAMPUS_VERSION_UNKNOWN'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1' -Current '2.1.10' } 'RELAY_CAMPUS_VERSION_UNKNOWN'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' } 'RELAY_CAMPUS_VERSION_UNKNOWN'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' -Current '2.1' } 'RELAY_CAMPUS_VERSION_UNKNOWN'
    $db.status='NotSigned'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' -Current '2.1.10' } 'publisher'
    $db.status='Valid'
    $db.version='2.1.10.0'
    Assert-Equal '"upToDate"' (Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' -Current '2.1.10')
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10.1' -Current '2.1.10' } 'RELAY_CAMPUS_VERSION_MISMATCH'
    $db.version='2.1.9.99'
    Assert-Equal '"upToDate"' (Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.9.99' -Current '2.1.10')
    $db.version='2.1.11.0'
    Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' -Current '2.1.10' } 'RELAY_CAMPUS_VERSION_MISMATCH'
    Assert-Equal 2 $db.starts
    foreach ($version in '','1.2','1.2.3.4.5','999999999999.1.1') {
        $db.version=$version
        Assert-Rejection { Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10' -Current '2.1.10' } 'RELAY_CAMPUS_VERSION_UNKNOWN'
    }
    Assert-Equal 2 $db.starts
    $db.version='2.1.10.1'
    $db.fileVersion='2.1.10.1'
    Assert-Equal '"completed"' (Invoke-CampusInstaller $installer -Portal -Update -Expected '2.1.10.1' -Current '2.1.10')
    $db.fileVersion=$null
    Assert-Equal '"completed"' (Invoke-CampusInstaller $installer -Portal)
    Assert-Equal 4 $db.starts
} finally {
    [IO.File]::Delete($installer)
    [IO.Directory]::Delete($fixture,$false)
}
Write-Output 'PASS: offline package identity, scope, results and mocked aTrust setup.'

# Only the standard, machine-owned, publisher-verified uninstall executable is eligible.
$root = 'C:\Program Files\Sangfor\aTrust'
$tray = "$root\aTrustTray\aTrustTray.exe"
$remove = "$root\uninstall.exe"
$registration = [pscustomobject]@{DisplayName='aTrust';Publisher='Sangfor Technologies Inc.';UninstallString='"' + $remove + '"'}
$registration | Add-Member ScriptMethod GetValue { param($n) $this.$n }
function Get-ChildItem($LiteralPath,$ErrorAction) {
    if ($LiteralPath -notlike 'HKLM:\SOFTWARE\*') { throw 'Unexpected registry location.' }
    return $registration
}
function Get-Item($LiteralPath,[switch]$Force) { return @{Attributes=$db.attrs;PSIsContainer=$false} }
function Get-AuthenticodeSignature($LiteralPath) {
    if ($LiteralPath -ne $remove) { throw 'Unexpected uninstaller.' }
    return @{Status=$db.status;SignerCertificate=@{Subject=$db.subject}}
}
$db.status='Valid'
$db.subject='CN=Sangfor, O=Sangfor Technologies Inc., C=CN'
Assert-Equal $remove (Get-CampusUninstaller $tray)
$db.status='NotSigned'
Assert-Equal $null (Get-CampusUninstaller $tray)
$db.status='Valid'
$db.attrs=[IO.FileAttributes]::ReparsePoint
Assert-Equal $null (Get-CampusUninstaller $tray)
$db.attrs=0
foreach ($bad in ('"' + $remove + '" -s'),'C:\custom\uninstall.exe',"$root\other.exe") {
    $registration.UninstallString=$bad
    Assert-Equal $null (Get-CampusUninstaller $tray)
}
Write-Output 'PASS: mocked aTrust uninstaller identity and unsafe argument rejection.'
