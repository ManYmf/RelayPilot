# Embedded in RelayPilot's elevated Windows worker. Input is a deserialized
# $request, not a command line. Progress lines precede a single JSON result.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$system = [Environment]::GetFolderPath('System')
$env:PSModulePath = "$system\WindowsPowerShell\v1.0\Modules"
$env:Path = "$system;$system\Wbem;$system\WindowsPowerShell\v1.0;$system\OpenSSH"
Set-Location -LiteralPath $system

$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RelayPilotMeshSSH'
$standaloneDir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RelayPilotMeshOpenSSH-10.4.0.0p1'
$sshd = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\sshd.exe'
$keygen = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\ssh-keygen.exe'
$defaultConfig = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'ssh\sshd_config'
$defaultTemplate = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\sshd_config_default'
$receipt = Join-Path $root 'windows-template.stamp'
$stateFile = Join-Path $root 'state.json'
$config = Join-Path $root 'sshd_config'
$pair = Join-Path $root 'pair.pub'
$hostKey = Join-Path $root 'host_ed25519'
$command = '"' + $sshd + '" -f "' + $config + '"'
$stockRule = 'OpenSSH-Server-In-TCP'
$rule = 'RelayPilot-MeshSSH-In-TCP'

$temporaryRule = 'RelayPilot-MeshSSH-Pair-TCP'
$pendingFile = Join-Path $root 'prepared.json'
$recoveryFile = Join-Path $root 'recovery.json'
$recoveryExe = Join-Path $root 'recovery.exe'
$recoveryName = 'RelayPilotMeshRecovery'

function Test-MeshIPv4([string]$Address) {
    $ip = $null
    return [IPAddress]::TryParse($Address, [ref]$ip) -and $ip.ToString() -ceq $Address -and
        $ip.AddressFamily -eq 'InterNetwork' -and $ip.GetAddressBytes()[0] -eq 100 -and
        $ip.GetAddressBytes()[1] -in (64..127) -and $Address -ne '100.100.100.100'
}

function Invoke-MeshCli([string]$Arguments) {
    $exe = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tailscale\tailscale.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'tailscale-missing' }
    $psi = [Diagnostics.ProcessStartInfo]::new($exe, $Arguments)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit(6000)) { $p.Kill(); throw 'tailscale-timeout' }
        if ($p.ExitCode -ne 0) { throw 'tailscale-unavailable' }
        return $outTask.GetAwaiter().GetResult()
    } finally { $p.Dispose() }
}

function Get-MeshStatus {
    $status = Invoke-MeshCli 'status --json' | ConvertFrom-Json
    if ($status.BackendState -ne 'Running' -or $status.Self.Online -isnot [bool] -or
        !$status.Self.Online -or $status.Self.Expired -or !$status.Self.ID) { throw 'self-offline' }
    return $status
}

function Get-MeshNode($Status, [string]$PeerIp, [switch]$AllowOfflinePeer) {
    if (!(Test-MeshIPv4 $PeerIp)) { throw 'invalid-ip' }
    $local = @($Status.Self.TailscaleIPs | Where-Object { Test-MeshIPv4 $_ })
    if ($local.Count -ne 1 -or !$Status.Self.ID) { throw 'missing-local-ip' }
    if ($PeerIp -ceq $local[0]) { throw 'self' }
    $remote = @($Status.Peer.PSObject.Properties | ForEach-Object { $_.Value } | Where-Object { $_.TailscaleIPs -ccontains $PeerIp })
    if ($remote.Count -ne 1 -or !$remote[0].ID -or $remote[0].ID -ceq $Status.Self.ID) {
        throw 'unknown-or-ambiguous-peer'
    }
    if ($remote[0].Online -isnot [bool] -or (!$AllowOfflinePeer -and !$remote[0].Online) -or $remote[0].Expired) {
        throw 'peer-offline'
    }
    [pscustomobject]@{ LocalIp = $local[0]; LocalId = $Status.Self.ID; PeerIp = $PeerIp; PeerId = $remote[0].ID }
}

function Get-MeshRoute([string]$Destination) {
    $best = @(Find-NetRoute -RemoteIPAddress $Destination -ErrorAction Stop)
    $route = @($best | Where-Object DestinationPrefix)
    $source = @($best | Where-Object IPAddress)
    if ($route.Count -ne 1 -or $source.Count -ne 1 -or
        $route[0].InterfaceIndex -ne $source[0].InterfaceIndex) { throw 'ambiguous-route' }
    $adapter = Get-NetAdapter -InterfaceIndex $route[0].InterfaceIndex -ErrorAction Stop
    if ($adapter.Status -ne 'Up') { throw 'adapter-down' }
    [pscustomobject]@{
        Alias = $adapter.Name
        Description = $adapter.InterfaceDescription
        Address = $source[0].IPAddress
    }
}

function Assert-MeshRoute($Node) {
    $via = Get-MeshRoute $Node.PeerIp
    if ($via.Description -notmatch '^Tailscale(?: Tunnel)?(?: #\d+)?$' -or
        $via.Address -cne $Node.LocalIp) { throw 'wrong-route' }
    return $via
}

function New-MeshSecurity([switch]$Directory) {
    if ($Directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $inherit = 'ContainerInherit,ObjectInherit'
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $inherit = 'None'
    }
    $acl.SetAccessRuleProtection($true, $false)
    $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $acl.SetOwner($admins)
    foreach ($identity in @($admins, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $identity, 'FullControl', $inherit, 'None', 'Allow'))
    }
    return $acl
}

function Test-MeshSecurity($Acl) {
    $sid = [Security.Principal.SecurityIdentifier]
    if (!$Acl.AreAccessRulesProtected -or $Acl.GetOwner($sid).Value -ne 'S-1-5-32-544') { return $false }
    $rules = $Acl.GetAccessRules($true, $true, $sid)
    if ($rules.Count -ne 2) { return $false }
    foreach ($id in @('S-1-5-32-544','S-1-5-18')) {
        if (!($rules | Where-Object {
            $_.IdentityReference.Value -eq $id -and $_.AccessControlType -eq 'Allow' -and
            $_.FileSystemRights -eq 'FullControl' -and !$_.IsInherited
        })) { return $false }
    }
    return $true
}

function Get-MeshTemplateStamp([string]$DefaultPath, [string]$TemplatePath) {
    foreach ($path in @($DefaultPath, $TemplatePath)) {
        if (!$path) { continue }
        if (!(Test-Path -LiteralPath $path -PathType Leaf) -or
            ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ((Get-Item -LiteralPath (Split-Path -Parent $path) -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Cannot verify the original Windows OpenSSH template. Preserve the existing SSH installation.'
        }
    }
    $info = Get-Item -LiteralPath $DefaultPath -Force
    $hash = (Get-FileHash -LiteralPath $DefaultPath -Algorithm SHA256).Hash
    if ($TemplatePath -and (Get-FileHash -LiteralPath $TemplatePath -Algorithm SHA256).Hash -cne $hash) {
        throw 'The system sshd_config differs from the Windows template. Preserve the existing SSH installation.'
    }
    return "$hash/$($info.CreationTimeUtc.Ticks)/$($info.LastWriteTimeUtc.Ticks)"
}

function Get-MeshServerConfig($Node, [string]$Account, [string]$Root) {
    if ($Account -cnotmatch '\A[a-z0-9_][a-z0-9._-]{0,19}\z' -or
        !(Test-MeshIPv4 $Node.LocalIp) -or !(Test-MeshIPv4 $Node.PeerIp) -or
        $Node.LocalIp -eq $Node.PeerIp) { throw 'invalid-account-or-node' }
    $folder = $Root.Replace('\', '/')
    if ($folder -cnotmatch '\A[A-Za-z]:/[A-Za-z0-9_ /.-]+\z') { throw 'unexpected-install-path' }
    $sftp = 'sftp-server.exe'
    if ($Node.standalone) {
        $bin = $standaloneDir.Replace('\', '/')
        if ($bin -cnotmatch '\A[A-Za-z]:/[A-Za-z0-9_ /.-]+\z') { throw 'unexpected-runtime-path' }
        $sftp = '"' + $bin + '/sftp-server.exe"'
    }
    return @"
AddressFamily inet
Port 22
ListenAddress $($Node.LocalIp)
HostKey "$folder/host_ed25519"
AllowUsers $Account@$($Node.PeerIp)
AuthenticationMethods publickey
PasswordAuthentication no
PubkeyAuthentication yes
AuthorizedKeysFile "$folder/pair.pub"
AllowAgentForwarding no
AllowTcpForwarding local
PermitOpen localhost:* 127.0.0.1:* [::1]:*
Subsystem sftp $sftp
"@
}

function Get-StockService {
    $item = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if (!$item -or $item.StartName -ne 'LocalSystem' -or $item.StartMode -ne 'Manual') {
        throw 'Requires the verified OpenSSH Server service in manual mode.'
    }
    return $item
}

function Set-ServerPath([string]$Path) {
    $item = Get-StockService
    if ($item.State -ne 'Stopped') { throw 'sshd must be stopped.' }
    if ($Path -eq $command) { Assert-StockPath $item.PathName }
    elseif ($item.PathName -ne $command) { throw 'Service ownership changed. Leave the current service untouched.' }
    $result = Invoke-CimMethod -InputObject $item -MethodName Change -Arguments @{ PathName = $Path }
    if ($result.ReturnValue -ne 0 -or (Get-StockService).PathName -ne $Path) { throw 'Cannot set the verified sshd launch path.' }
}

function Assert-StockPath([string]$Path) {
    if ($Path -notin @($sshd, ('"' + $sshd + '"'))) { throw 'Custom service paths are not supported.' }
}

function Assert-TrustedOpenSsh {
    foreach ($exe in @($sshd,$keygen,"$system\OpenSSH\ssh.exe","$system\OpenSSH\sftp.exe")) {
        $sign = Get-AuthenticodeSignature -LiteralPath $exe
        if ($sign.Status -ne 'Valid' -or $sign.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
            throw 'A trusted Windows OpenSSH binary is required.'
        }
    }
}

function Assert-ProtectedItem([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-MeshSecurity ($item.GetAccessControl()))) {
        throw 'The owner or permissions of a RelayPilot SSH item changed. Inspect the managed directory before continuing.'
    }
}

function Write-NewProtectedFile([string]$Path, [string]$Content) {
    $stream = [IO.FileStream]::new($Path, 'CreateNew',
        'Write', 'None', 4096, 'None', (New-MeshSecurity))
    try {
        try { $bytes = [Text.Encoding]::UTF8.GetBytes($Content); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
        Assert-ProtectedItem $Path
    } catch { [IO.File]::Delete($Path); throw }
}

function Get-MeshEd25519([string]$Record) {
    if ($Record -cnotmatch '\Assh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n]*)?\z') {
        throw 'Expected exactly one Ed25519 public key.'
    }
    $encoded = $Matches[1]
    $blob = [Convert]::FromBase64String($encoded)
    if ($blob.Length -ne 51 -or [BitConverter]::ToString($blob,0,19) -cne '00-00-00-0B-73-73-68-2D-65-64-32-35-35-31-39-00-00-00-20') {
        throw 'Invalid Ed25519 public key.'
    }
    return "ssh-ed25519 $encoded"
}

function Assert-MeshSession($Request) {
    if ($Request.session -isnot [string] -or $Request.session -cnotmatch '\A[0-9a-f]{32}\z') {
        throw 'Invalid pairing session.'
    }
}

function Assert-MeshIdentity($Data, [switch]$AllowOfflinePeer) {
    $node = Get-MeshNode (Get-MeshStatus) $Data.peerIp -AllowOfflinePeer:$AllowOfflinePeer
    if ($node.LocalId -cne $Data.localId -or $node.PeerId -cne $Data.peerId -or $node.LocalIp -cne $Data.localIp) {
        throw 'Tailscale identity changed.'
    }
    $via = Assert-MeshRoute $node
    if ($via.Alias -notmatch '^Tailscale(?: Tunnel)?(?: #\d+)?$') { throw 'Unexpected Tailscale interface.' }
    return $via.Alias
}

function Resolve-MeshLocalSid([string]$Name) {
    $alias = [Security.Principal.NTAccount]::new([Environment]::MachineName, $Name)
    return $alias.Translate([Security.Principal.SecurityIdentifier]).Value
}

function Get-MeshUserId([string]$Account) {
    if ($Account -cnotmatch '\A[a-z0-9_][a-z0-9._-]{0,19}\z') { throw 'Unsupported local account name.' }
    $item = Get-LocalUser -Name $Account
    if (!$item.Enabled -or $item.PrincipalSource -notin @('Local','MicrosoftAccount') -or
        $item.Name.ToLowerInvariant() -cne $Account) {
        throw 'Select an enabled local Windows username. Domain and Entra accounts are unsupported.'
    }
    # A linked Microsoft account is usable only through its machine-local SAM
    # name. Never treat an email address or a domain principal as a local user.
    if ((Resolve-MeshLocalSid $item.Name) -cne $item.SID.Value) {
        throw 'Cannot verify the local Windows account identity.'
    }
    return $item.SID.Value
}

function Assert-Account($State) {
    if ($State.user -and (Get-MeshUserId $State.user) -cne $State.sid) { throw 'The local Windows account changed.' }
}

function Assert-FreePort {
    if (Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 22) { throw 'TCP port 22 is already in use.' }
}

function Assert-IdleServer {
    Assert-FreePort
    $svc = Get-StockService
    Assert-StockPath $svc.PathName
    if ($svc.State -ne 'Stopped') { throw 'Refusing to change an existing SSH service.' }
    return $svc
}

function Assert-DefaultConfig {
    $folder = Split-Path -Parent $defaultConfig
    if ((Test-Path -LiteralPath $folder) -and
        ((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing a redirected Windows SSH data folder.'
    }
    if (Test-Path -LiteralPath $receipt) {
        Assert-ProtectedItem $receipt
        # The admin-only receipt pinned the original template on its first creation.
        # Switching server editions must not assume both ship an identical template.
        if ([IO.File]::ReadAllText($receipt) -cne (Get-MeshTemplateStamp $defaultConfig)) {
            throw 'The Windows SSH configuration has changed.'
        }
    } elseif (Test-Path -LiteralPath $defaultConfig) {
        throw 'Existing sshd_config found. RelayPilot will not take over this installation.'
    }
}

function Assert-EmptyDirectory {
    if (!(Test-Path -LiteralPath $root)) { return }
    Assert-ProtectedItem $root
    if (Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.FullName -ne $receipt -or $_.PSIsContainer }) {
        throw 'Managed SSH setup already exists. Undo it before pairing again.'
    }
}

function Get-Rules([string]$Store = 'PersistentStore') {
    Get-NetFirewallRule -PolicyStore $Store | Where-Object Name -in @($rule,$stockRule,$temporaryRule)
}

function Write-MeshProgress([string]$Phase, $Percent = $null) {
    $update = @{phase=$Phase; percent=$Percent} | ConvertTo-Json -Compress
    [Console]::Out.WriteLine('@mesh:' + $update)
}

function Invoke-MeshCapabilityInstall([string]$Name, [string]$Phase) {
    # DISM reports progress through the PowerShell host, not the success stream.
    $pipeline = [PowerShell]::Create()
    try {
        $null = $pipeline.AddCommand('Add-WindowsCapability').AddParameter('Online').AddParameter('Name', $Name).AddParameter('ErrorAction', 'Stop')
        return Invoke-MeshProgressPipeline $pipeline $Phase
    } finally { $pipeline.Dispose() }
}

function Invoke-MeshProgressPipeline([PowerShell]$Pipeline, [string]$Phase) {
    $task = $Pipeline.BeginInvoke()
    $last = -1
    while (!$task.AsyncWaitHandle.WaitOne(400)) {
        $records = $Pipeline.Streams.Progress
        if (!$records.Count) { continue }
        $record = $records[$records.Count - 1]
        $value = $record.PercentComplete
        if ($record.RecordType -eq 'Processing' -and $value -ge 0 -and $value -le 100 -and $value -ne $last) {
            Write-MeshProgress $Phase $value
            $last = $value
        }
    }
    return $Pipeline.EndInvoke($task)
}

function Get-MeshCapabilityError($Failure, [string]$Since) {
    $ex = $Failure.Exception
    while ($ex) {
        if ($ex.Message -match '0x[89a-f][0-9a-f]{7}') { return $Matches[0] }
        $hr = '0x{0:X8}' -f $ex.HResult
        if ($hr -match '^0x80(0F|24|07)') { return $hr }
        $ex = $ex.InnerException
    }
    # The localized DISM cmdlet can drop the HRESULT. Only use this invocation's record.
    $log = Join-Path $env:SystemRoot 'Logs\DISM\dism.log'
    $match = Get-Content -LiteralPath $log -Tail 100 -ErrorAction SilentlyContinue |
        Where-Object { $_ -ge $Since -and $_ -match "^\d{4}-.+Error +DISM +API: PID=$PID .+DismAddCapabilityInternal\(hr:(0x[0-9a-f]{8})\)" } |
        Select-Object -Last 1
    if ($match -match 'hr:(0x[0-9a-f]{8})') { return $Matches[1] }
}

function Install-MeshCapability([string]$Name) {
    $phase = if ($Name -like 'OpenSSH.Server*') { 'server' } else { 'client' }
    $since = [DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
    try {
        $capability = Get-WindowsCapability -Online -Name $Name
        if ($capability.State -eq 'Installed') { return }
        if ($capability.State -ne 'NotPresent') { throw 'Windows OpenSSH is unavailable or awaiting a restart.' }
        Write-MeshProgress $phase
        $result = Invoke-MeshCapabilityInstall $Name $phase
        if ($result.RestartNeeded) { throw 'Windows requires a restart. Reboot and pair again.' }
    } catch {
        $failure = $_
        $code = Get-MeshCapabilityError $failure $since
        throw "$Name $code $($failure.Exception.Message)"
    }
}

function Assert-StandaloneAvailable {
    Assert-FreePort
    if ((Get-CimInstance Win32_Service -Filter "Name='sshd'") -or
        (Get-Rules | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' })) {
        throw 'An SSH service or active Windows SSH rule already exists. The standalone server cannot replace it.'
    }
}

function New-StandaloneService {
    Assert-StandaloneAvailable
    $null = New-Service -Name sshd -DisplayName 'RelayPilot OpenSSH Server' -BinaryPathName $command -StartupType Manual -ErrorAction Stop
    $null = & "$system\sc.exe" privs sshd SeAssignPrimaryTokenPrivilege/SeTcbPrivilege/SeBackupPrivilege/SeRestorePrivilege/SeImpersonatePrivilege
    if ($LASTEXITCODE) { throw 'Could not restrict the OpenSSH service privileges.' }
}

function Assert-StandaloneService($svc) {
    if ($svc.PathName -ne $command -or $svc.DisplayName -ne 'RelayPilot OpenSSH Server' -or
        $svc.StartName -ne 'LocalSystem' -or $svc.StartMode -ne 'Manual') {
        throw 'Service ownership changed. Refusing to modify another SSH installation.'
    }
}

function Remove-StandaloneService {
    $svc = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if (!$svc) { return }
    Assert-StandaloneService $svc
    if ($svc.State -ne 'Stopped') { Stop-Service -Name sshd -ErrorAction Stop }
    if ((Invoke-CimMethod -InputObject $svc -MethodName Delete).ReturnValue -ne 0) {
        throw 'Could not remove the standalone OpenSSH service.'
    }
}

function Initialize-MeshOpenSsh([bool]$Standalone) {
    Assert-FreePort
    $existing = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if ($Standalone) { Assert-StandaloneAvailable }
    if ($existing) { $null = Assert-IdleServer }
    $prior = @(Get-Rules)
    if ($prior.Name -contains $rule -or $prior.Name -contains $temporaryRule) {
        throw 'A managed SSH firewall rule already exists. Undo the old setup first.'
    }
    if (!$Standalone -and !$existing -and $prior.Name -contains $stockRule) {
        throw 'An existing SSH firewall rule has no matching built-in service.'
    }
    if (!(Test-Path -LiteralPath $keygen) -or !(Test-Path -LiteralPath "$system\OpenSSH\ssh.exe") -or
        !(Test-Path -LiteralPath "$system\OpenSSH\sftp.exe")) {
        Install-MeshCapability 'OpenSSH.Client~~~~0.0.1.0'
    }
    if ($Standalone) {
        Write-MeshProgress 'standalone'
        Install-MeshStandalone
        Assert-TrustedOpenSsh
        return
    }
    if (!$existing) {
        try { Install-MeshCapability 'OpenSSH.Server~~~~0.0.1.0' }
        finally {
            # A fresh FoD installation creates a broad allow rule. It never belonged
            # to the user, so cancellation and Undo must not enable it again.
            if (Get-Rules | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' }) {
                $null = Disable-NetFirewallRule -Name $stockRule -PolicyStore PersistentStore
            }
        }
    }
    Assert-TrustedOpenSsh
    return Assert-IdleServer
}

function Set-MeshMarker([string]$Value) {
    # Read-only hint for the non-elevated UI. Never use it as proof of ownership.
    $key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SOFTWARE\RelayPilot')
    try {
        if ($Value) { $key.SetValue('MeshSSH', $Value, 'String') }
        else { $key.DeleteValue('MeshSSH', $false) }
    } finally { $key.Dispose() }
}

function New-ManagedDirectory {
    if (!(Test-Path -LiteralPath $root)) {
        [IO.DirectoryInfo]::new($root).Create((New-MeshSecurity -Directory))
    }
    Assert-ProtectedItem $root
}

function New-MeshHostKey {
    # ProcessStartInfo is intentional. PS 5.1 drops an empty argument for -N.
    $argsLine = '-q -t ed25519 -N "" -C RelayPilot -f "' + $hostKey + '"'
    $psi = [Diagnostics.ProcessStartInfo]::new($keygen, $argsLine)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $p.StandardInput.Close()
        if (!$p.WaitForExit(15000)) { $p.Kill(); throw 'Timed out generating the SSH host key.' }
        if ($p.ExitCode) { throw 'Host key generation failed.' }
    } finally { $p.Dispose() }
    foreach ($path in @($hostKey, "$hostKey.pub")) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected host key link.' }
        $item.SetAccessControl((New-MeshSecurity))
        Assert-ProtectedItem $path
    }
    return Get-MeshEd25519 ([IO.File]::ReadAllText("$hostKey.pub").Trim())
}

function New-ScopedRule($State, [string]$Name, [string]$Program) {
    if (Get-Rules | Where-Object Name -eq $Name) { throw 'Firewall rule name is already in use.' }
    $options = @{
        Name = $Name; DisplayName = $Name; PolicyStore = 'PersistentStore'
        Enabled = 'True'; Direction = 'Inbound'; Action = 'Allow'; Profile = 'Any'
        InterfaceAlias = $State.alias; Program = $Program; Protocol = 'TCP'; LocalPort = 22
        LocalAddress = $State.localIp; RemoteAddress = $State.peerIp
    }
    $null = New-NetFirewallRule @options
}

function Assert-ScopedRule($State, [string]$Name, [string]$Program, [string]$Alias) {
    $active = @(Get-Rules 'ActiveStore')
    if ($active | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' }) {
        throw 'An unrestricted SSH firewall rule is still active.'
    }
    $entry = @($active | Where-Object Name -eq $Name)
    if ($entry.Count -ne 1 -or $entry[0].Enabled -ne 'True' -or
        $entry[0].Direction -ne 'Inbound' -or $entry[0].Action -ne 'Allow') {
        throw 'The scoped SSH firewall rule is not active.'
    }
    $address = $entry[0] | Get-NetFirewallAddressFilter
    $port = $entry[0] | Get-NetFirewallPortFilter
    $app = $entry[0] | Get-NetFirewallApplicationFilter
    $adapter = $entry[0] | Get-NetFirewallInterfaceFilter
    if (($address.LocalAddress -join ',') -ne $State.localIp -or ($address.RemoteAddress -join ',') -ne $State.peerIp -or
        $port.Protocol -notin @('TCP','6') -or ($port.LocalPort -join ',') -ne '22' -or
        [Environment]::ExpandEnvironmentVariables($app.Program) -ne $Program -or
        ($adapter.InterfaceAlias -join ',') -ne $Alias) { throw 'The SSH firewall scope changed.' }
}

function Remove-ManagedRule([string]$Name) {
    if (Get-Rules | Where-Object Name -eq $Name) {
        $null = Remove-NetFirewallRule -Name $Name -PolicyStore PersistentStore
    }
}

function Remove-PairFiles([switch]$KeepState) {
    if (!(Test-Path -LiteralPath $root)) { return }
    Assert-ProtectedItem $root
    foreach ($file in @($pair,$config,"$hostKey.pub",$hostKey,$pendingFile,$stateFile)) {
        if ($KeepState -and $file -eq $stateFile) { continue }
        if ([IO.File]::Exists($file)) {
            if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'Unexpected link in the managed directory.'
            }
            [IO.File]::Delete($file)
        }
    }
    if (!$KeepState -and !(Test-Path -LiteralPath $receipt)) { [IO.Directory]::Delete($root, $false) }
}

function Undo-MeshServer($State, [switch]$Report) {
    $result = @{}
    if ($State.configHash) {
        try {
            if ((Test-Path -LiteralPath $recoveryFile) -or (Test-Path -LiteralPath $recoveryExe) -or (Get-RecoveryService)) {
                $result = Disable-MeshRecovery $State -Revoke
            }
        } catch {
            # An unreadable helper record must not leave an SSH grant in place.
            $result = @{cleanupIncomplete=$true}
        }
    }
    if ($State.listener) { Remove-ManagedRule $temporaryRule }
    if ($State.standalone) {
        if ($State.configHash) { Remove-StandaloneService }
    } else {
        Assert-StockPath $State.original
        $svc = Get-StockService
        if ($svc.PathName -eq $command) {
            if ($svc.State -ne 'Stopped') { Stop-Service -Name sshd -ErrorAction Stop }
            Set-ServerPath $State.original
        } elseif ($svc.PathName -ne $State.original -or $svc.State -ne 'Stopped') {
            throw 'Service ownership changed. Refusing to overwrite another SSH installation.'
        }
    }
    if ($State.configHash) { Remove-ManagedRule $rule }
    if (!$State.standalone -and $State.restoreRule) { $null = Enable-NetFirewallRule -Name $stockRule -PolicyStore PersistentStore }
    Remove-PairFiles -KeepState:([bool]$result.cleanupIncomplete)
    if (!$result.cleanupIncomplete) { Set-MeshMarker '' }
    elseif (!$Report) { throw 'SSH access revoked. Recovery files require inspection.' }
    if ($Report) { return $result }
}

function Assert-HostKey($State) {
    foreach ($file in @($hostKey,"$hostKey.pub")) { Assert-ProtectedItem $file }
    if ($State.session -and ((Get-FileHash -LiteralPath $hostKey).Hash -cne $State.hostHash -or
        (Get-MeshEd25519 ([IO.File]::ReadAllText("$hostKey.pub").Trim())) -cne $State.hostKey)) {
        throw 'The SSH server key changed.'
    }
}

function Assert-ServerConfig {
    & $sshd -t -f $config
    if ($LASTEXITCODE) { throw 'OpenSSH rejected the server configuration.' }
}

function Start-MeshServer($State, [switch]$AllowOfflinePeer, [switch]$Report) {
    $svc = Get-StockService
    if ($svc.PathName -ne $command -or $svc.State -notin @('Stopped','Running')) {
        throw 'Expected a RelayPilot-managed SSH service.'
    }
    if ($State.standalone) {
        Assert-StandaloneService $svc
        Assert-MeshStandalone
    }
    Assert-TrustedOpenSsh
    Assert-Account $State
    Assert-HostKey $State
    foreach ($path in @($config,$pair)) { Assert-ProtectedItem $path }
    if ((Get-FileHash -LiteralPath $config).Hash -cne $State.configHash -or
        (Get-FileHash -LiteralPath $pair).Hash -cne $State.pairHash) { throw 'Managed SSH configuration changed.' }
    $alias = Assert-MeshIdentity $State -AllowOfflinePeer:$AllowOfflinePeer
    Assert-ScopedRule $State $rule $sshd $alias
    $start = $svc.State -eq 'Stopped'
    $first = !(Test-Path -LiteralPath $defaultConfig) -and !(Test-Path -LiteralPath $receipt)
    try {
        if ($start) {
            Assert-FreePort
            Assert-ServerConfig
            Start-Service -Name sshd -ErrorAction Stop
        }
        for ($i=0; $i -lt 8; $i++) {
            $svc = Get-StockService
            $bindings = @(Get-NetTCPConnection -State Listen | Where-Object OwningProcess -eq $svc.ProcessId)
            if ($svc.State -eq 'Running' -and $bindings.Count -eq 1 -and
                $bindings[0].LocalAddress -ceq $State.localIp -and $bindings[0].LocalPort -eq 22) {
                if ($Report -and $start) { return $svc.ProcessId }
                return
            }
            Start-Sleep -Milliseconds 300
        }
        throw 'Could not verify a single SSH listener on the Tailscale interface.'
    } catch {
        if ($start -and (Get-StockService).PathName -eq $command -and (Get-StockService).State -ne 'Stopped') {
            Stop-Service -Name sshd -ErrorAction Stop
        }
        throw
    } finally {
        if ($first -and (Test-Path -LiteralPath $defaultConfig)) {
            # sshd can leave the Windows stock template even when -f is supplied.
            # Do not allow a future installation to replace an unverified config.
            try { Write-NewProtectedFile $receipt (Get-MeshTemplateStamp $defaultConfig $defaultTemplate) }
            catch { Write-Warning 'Windows created an unrecognized default SSH configuration.' }
        }
    }
}

function New-MeshPreparation($Request) {
    Assert-MeshSession $Request
    if ($Request.listener -isnot [bool] -or $Request.program -cnotmatch '\A[A-Za-z]:\\[^*?"\r\n]+\.[Ee][Xx][Ee]\z' -or
        !(Test-Path -LiteralPath $Request.program -PathType Leaf)) {
        throw 'Missing RelayPilot executable.'
    }
    $sid = Get-MeshUserId $Request.user
    $null = Assert-MeshIdentity $Request
    Assert-EmptyDirectory
    Assert-DefaultConfig
    $svc = Initialize-MeshOpenSsh ([bool]$Request.standalone)
    # Windows Update can take minutes. Do not use the pre-install network snapshot.
    Write-MeshProgress 'routes'
    $alias = Assert-MeshIdentity $Request
    if ($Request.standalone) { Assert-StandaloneAvailable }
    Assert-EmptyDirectory
    Assert-DefaultConfig
    $state = [ordered]@{
        session = $Request.session; program = $Request.program; listener = $Request.listener
        user = $Request.user; sid = $sid; alias = $alias
        localId = $Request.localId; localIp = $Request.localIp
        peerId = $Request.peerId; peerIp = $Request.peerIp
        standalone = [bool]$Request.standalone
        original = $svc.PathName
        restoreRule = !$Request.standalone -and [bool](Get-Rules | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' })
    }
    Assert-Account $state
    New-ManagedDirectory
    try {
        Write-MeshProgress 'keys'
        $state.hostKey = New-MeshHostKey
        $state.hostHash = (Get-FileHash -LiteralPath $hostKey).Hash
        Write-NewProtectedFile $pendingFile ($state | ConvertTo-Json -Compress)
        Set-MeshMarker 'prepared'
        if ($state.restoreRule) { $null = Disable-NetFirewallRule -Name $stockRule -PolicyStore PersistentStore }
        if ($state.listener) {
            New-ScopedRule $state $temporaryRule $state.program
            Assert-ScopedRule $state $temporaryRule $state.program $alias
        }
        return @{ hostKey = $state.hostKey }
    } catch {
        Undo-MeshServer $state
        throw
    }
}

function Complete-MeshPreparation($Request, $State) {
    if ($State.configHash) { throw 'This pairing is already installed.' }
    if ([bool]$State.standalone -ne [bool]$Request.standalone) { throw 'Server choice changed. Pair again.' }
    foreach ($name in @('program','listener','user','localId','localIp','peerId','peerIp')) {
        if ($State.$name -cne $Request.$name) { throw 'Pairing details changed. Pair again.' }
    }
    $key = Get-MeshEd25519 $Request.peerKey
    if ($key -ceq $State.hostKey) { throw 'Refusing to use the SSH host key as a client key.' }
    try {
        if ($State.standalone) {
            Assert-StandaloneAvailable
            Assert-MeshStandalone
        }
        Assert-TrustedOpenSsh
        Assert-DefaultConfig
        Assert-Account $State
        Assert-HostKey $State
        if ((!$State.standalone -and (Assert-IdleServer).PathName -ne $State.original) -or
            (Assert-MeshIdentity $State) -cne $State.alias) {
            throw 'The local service or Tailscale adapter changed.'
        }
        if ($State.listener) { Remove-ManagedRule $temporaryRule }
        $content = Get-MeshServerConfig $State $State.user $root
        Write-NewProtectedFile $config ($content + [char]10)
        Write-NewProtectedFile $pair ($key + [char]10)
        $State | Add-Member -NotePropertyName configHash -NotePropertyValue (Get-FileHash -LiteralPath $config).Hash
        $State | Add-Member -NotePropertyName pairHash -NotePropertyValue (Get-FileHash -LiteralPath $pair).Hash
        Write-NewProtectedFile $stateFile ($State | ConvertTo-Json -Compress)
        [IO.File]::Delete($pendingFile)
        New-ScopedRule $State $rule $sshd
        if ($State.standalone) { New-StandaloneService }
        else { Set-ServerPath $command }
        Start-MeshServer $State
        Set-MeshMarker 'installed'
    } catch {
        Undo-MeshServer $State
        throw
    }
}

function Invoke-MeshManaged($Request) {
    $action = $Request.action
    if ($action -cnotin @('prepare','abort','commit','undo','start','enable-recovery','disable-recovery','resume')) {
        throw 'Unsupported SSH operation.'
    }
    if ($action -in @('commit','abort')) { Assert-MeshSession $Request }
    $file = $null
    if (Test-Path -LiteralPath $root) {
        Assert-ProtectedItem $root
        if (Test-Path -LiteralPath $stateFile) { $file = $stateFile }
        elseif (Test-Path -LiteralPath $pendingFile) { $file = $pendingFile }
    }
    if ($action -eq 'prepare') {
        $standalone = $Request.standalone -is [bool] -and $Request.standalone
        if ($null -ne $Request.standalone -and $Request.standalone -isnot [bool]) { throw 'Invalid server choice.' }
    } elseif ($file) {
        Assert-ProtectedItem $file
        $state = [IO.File]::ReadAllText($file) | ConvertFrom-Json
        $standalone = $state.standalone -eq $true
    } else {
        if ($action -eq 'abort') { return @{} }
        if ($action -eq 'undo') {
            # Never report a successful revocation if a previous operation
            # lost the record needed to undo the service or firewall changes.
            $svc = Get-CimInstance Win32_Service -Filter "Name='sshd'"
            if ($svc.PathName -eq $command -or $svc.DisplayName -eq 'RelayPilot OpenSSH Server' -or
                (Test-Path -LiteralPath $recoveryFile) -or (Test-Path -LiteralPath $recoveryExe) -or (Get-RecoveryService) -or
                (Get-Rules | Where-Object Name -in @($rule,$temporaryRule))) {
                throw 'Managed SSH records are missing. Check the service and firewall before continuing.'
            }
            Assert-EmptyDirectory
            Set-MeshMarker ''
            return @{}
        }
        throw 'No matching SSH setup found.'
    }
    # Only the protected record selects paths for start, rollback and removal.
    if ($standalone) {
        $sshd = Join-Path $standaloneDir 'sshd.exe'
        $defaultTemplate = Join-Path $standaloneDir 'sshd_config_default'
        $command = '"' + $sshd + '" -f "' + $config + '"'
    }
    if ($action -eq 'prepare') { return New-MeshPreparation $Request }
    if ($action -in @('commit','abort') -and $state.session -cne $Request.session) {
        throw 'The SSH session is no longer current.'
    }
    if ($action -in @('start','enable-recovery','disable-recovery','resume') -and $file -ne $stateFile) {
        throw 'Pairing is unfinished. Undo and pair again.'
    }
    switch ($action) {
        'commit' { Complete-MeshPreparation $Request $state }
        'start' { Start-MeshServer $state -AllowOfflinePeer }
        'enable-recovery' { Enable-MeshRecovery $state $Request }
        'disable-recovery' { return Disable-MeshRecovery $state }
        'resume' { Resume-MeshServer $state }
        'undo' { return Undo-MeshServer $state -Report }
        default { Undo-MeshServer $state }
    }
    return @{}
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or ![Environment]::Is64BitProcess) {
    throw 'Windows administrator approval is required.'
}

# Serialize service and firewall updates across multiple desktop sessions.
$lock = [Threading.Mutex]::new($false,'Global\RelayPilot-MeshSSH-Setup')
try {
    try { $held = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Another SSH operation is in progress.' }
    try { Invoke-MeshManaged $request | ConvertTo-Json -Compress }
    finally { $lock.ReleaseMutex() }
} finally { $lock.Dispose() }
