# Only the registered Microsoft App Installer executable can receive these fixed IDs.
function Get-PackageTool {
    $packages = @(Get-AppxPackage -Name Microsoft.DesktopAppInstaller -PackageTypeFilter Main -ErrorAction Stop)
    if ($packages.Count -ne 1) { throw 'App Installer is unavailable.' }
    $pkg = $packages[0]
    if ($pkg.PackageFamilyName -cne 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe' -or $pkg.IsDevelopmentMode -or
        $pkg.SignatureKind -notin 'Store','System' -or $pkg.InstallLocation -notmatch '^[a-z]:\\') {
        throw 'Untrusted App Installer.'
    }
    $exe = Join-Path $pkg.InstallLocation 'winget.exe'
    $sig = Get-AuthenticodeSignature -LiteralPath $exe
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
        throw 'WinGet verification failed.'
    }
    return $exe
}

function Get-EditorScope([string]$Path) {
    if ($Path -notmatch '^[a-z]:\\.*\\Code\.exe$') { throw 'Missing standard VS Code executable.' }
    $roots = @{
        user = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
        machine = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
    }
    foreach ($scope in 'user','machine') {
        try { $keys = Get-ChildItem -LiteralPath $roots[$scope] -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] { continue }
        foreach ($key in $keys) {
            if ($key.PSChildName -notmatch '^\{[a-f0-9-]{36}\}_is1$') { continue }
            $location = $key.GetValue('InstallLocation')
            if ($location -and $key.GetValue('Publisher') -eq 'Microsoft Corporation' -and
                $key.GetValue('DisplayName') -in 'Microsoft Visual Studio Code','Microsoft Visual Studio Code (User)' -and
                [IO.Path]::Combine($location,'Code.exe') -eq $Path) { return $scope }
        }
    }
    throw 'Cannot match the VS Code installation to a package scope.'
}

function Get-PackageArguments([string]$Id, [string]$Action, [string]$Editor) {
    switch -CaseSensitive ($Action) {
        'install' { $verb = 'install' }
        'update' { $verb = 'upgrade' }
        'uninstall' { $verb = 'uninstall' }
        default { throw 'Unsupported package action.' }
    }
    switch -CaseSensitive ($Id) {
        'code' {
            $package = 'Microsoft.VisualStudioCode'
            if ($verb -eq 'install') {
                if ($Editor) { throw 'VS Code is already present.' }
                $scope = 'user'
            } else {
                $scope = Get-EditorScope $Editor
            }
        }
        'tailscale' {
            if ($verb -eq 'install') { throw 'Use the verified Tailscale installer.' }
            $package = 'Tailscale.Tailscale'
            $scope = 'machine'
        }
        default { throw 'Unsupported package.' }
    }
    return @($verb,'--id',$package,'--exact','--source','winget','--scope',$scope,'--interactive')
}

function Get-PackageResult([string]$Verb, [int]$Status) {
    if ($Status -eq 0) { return '"completed"' }
    # WinGet APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE is not a successful upgrade.
    if ($Verb -eq 'upgrade' -and $Status -eq -1978335189) { return '"upToDate"' }
    if ($Status -in 1641,3010) { return '"restartRequired"' }
    if ($Status -eq 1602) { return '"cancelled"' }
    throw "Package operation failed ($Status)."
}

$cli = Get-PackageTool
$arguments = @(Get-PackageArguments $env:RELAY_COMPONENT_ID $env:RELAY_COMPONENT_ACTION $env:RELAY_VSCODE)
# WinGet owns the installer UI. Do not accept agreements, ignore hashes, or force an upgrade.
& $cli @arguments 1>$null
Get-PackageResult $arguments[0] $LASTEXITCODE
