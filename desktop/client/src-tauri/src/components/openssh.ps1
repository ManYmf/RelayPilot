# The elevated worker supplies a decoded request. Only Windows owns component servicing.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

function Get-OpenSshCapabilityState($Name) {
    $items = @(Get-WindowsCapability -Online -Name $Name -ErrorAction Stop)
    if ($items.Count -ne 1 -or $items[0].Name -ne $Name) { throw 'Cannot identify the Windows OpenSSH capability.' }
    $state = [string]$items[0].State
    if ($state -notin 'Installed','NotPresent','InstallPending','UninstallPending') {
        throw 'Windows cannot determine the OpenSSH installation state.'
    }
    return $state
}

function Assert-OpenSshIdle([bool]$Server, [string]$State) {
    $marker = $null
    try { $marker = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\RelayPilot' -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] {}
    if ($marker.MeshSSH -or (Test-Path -LiteralPath (Join-Path $meshRoot 'state.json')) -or
        (Test-Path -LiteralPath (Join-Path $meshRoot 'prepared.json'))) {
        throw 'Revoke the RelayPilot SSH pairing before removing OpenSSH.'
    }
    $service = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction Stop
    if ($service -and ($service.PathName -notin $stock, ('"' + $stock + '"') -or
        $service.StartName -ne 'LocalSystem' -or $service.StartMode -ne 'Manual' -or $service.State -ne 'Stopped')) {
        throw 'Only the stopped, unmodified Windows OpenSSH service can be removed.'
    }
    if ($Server -and $State -in 'Installed','NotPresent' -and (($State -eq 'Installed') -xor [bool]$service)) {
        throw 'The sshd service and Windows capability disagree. Check Optional Features.'
    }
    $filter = "Name='ssh.exe' OR Name='sftp.exe' OR Name='scp.exe' OR Name='ssh-keygen.exe' OR " +
        "Name='sshd.exe' OR Name='sshd-session.exe' OR Name='sshd-auth.exe' OR Name='sftp-server.exe'"
    if (Get-CimInstance Win32_Process -Property Name -Filter $filter -ErrorAction Stop) {
        throw 'Close active SSH and SFTP sessions before removing OpenSSH.'
    }
}

function Invoke-OpenSshComponent($Request) {
    $keys = if ($Request -is [Collections.IDictionary]) { $Request.Keys } else { $Request.PSObject.Properties.Name }
    if ($keys.Count -ne 2 -or 'id' -cnotin $keys -or 'action' -cnotin $keys -or
        $Request.id -isnot [string] -or $Request.id -cnotin 'sshClient','sshServer' -or
        $Request.action -isnot [string] -or $Request.action -cnotin 'install','uninstall') {
        throw 'Invalid OpenSSH component request.'
    }
    $server = $Request.id -ceq 'sshServer'
    $name = if ($server) { 'OpenSSH.Server~~~~0.0.1.0' } else { 'OpenSSH.Client~~~~0.0.1.0' }
    $install = $Request.action -ceq 'install'
    $target = if ($install) { 'Installed' } else { 'NotPresent' }
    $state = Get-OpenSshCapabilityState $name
    if (!$install) { Assert-OpenSshIdle $server $state }
    if ($state -eq $target) { return '"completed"' }
    if ($state -in 'InstallPending','UninstallPending') { return '"restartRequired"' }

    if ($install) {
        if ($server -and (Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction Stop)) {
            throw 'An existing sshd service prevents Windows OpenSSH Server installation.'
        }
        $result = Add-WindowsCapability -Online -Name $name -ErrorAction Stop
    } else {
        $result = Remove-WindowsCapability -Online -Name $name -ErrorAction Stop
    }
    $after = Get-OpenSshCapabilityState $name
    if ($result.RestartNeeded -or $after -in 'InstallPending','UninstallPending') { return '"restartRequired"' }
    if ($after -ne $target) { throw "Windows did not finish servicing $name. Check Optional Features." }
    return '"completed"'
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or ![Environment]::Is64BitProcess) {
    throw 'Windows administrator approval is required.'
}
$stock = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\sshd.exe'
$meshRoot = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RelayPilotMeshSSH'
# The in-app lock does not cover pairings started in a second Windows session.
$lock = [Threading.Mutex]::new($false,'Global\RelayPilot-MeshSSH-Setup')
try {
    try { $held = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another SSH operation is in progress.' }
    try { Invoke-OpenSshComponent $request }
    finally { $lock.ReleaseMutex() }
} finally { $lock.Dispose() }
