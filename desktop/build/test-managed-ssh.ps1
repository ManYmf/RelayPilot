# Offline only. Do not dot-source the worker or execute its entry point.
# Run under both Windows PowerShell 5.1 and PowerShell 7.
$ErrorActionPreference = 'Stop'
$folder = Join-Path $PSScriptRoot '..\client\src-tauri\src\mesh'
$errors = $null
$source = (Get-Content "$folder\managed.ps1","$folder\recovery.ps1" -Raw -Encoding UTF8) -join [Environment]::NewLine
$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0].Message }
$skip = @('Get-MeshStatus','Get-MeshRoute','Set-MeshMarker','Assert-TrustedOpenSsh','Invoke-MeshCapabilityInstall','New-StandaloneService',
    'New-ManagedDirectory','Assert-ProtectedItem','Write-NewProtectedFile','New-MeshHostKey','Assert-ServerConfig',
    'Invoke-MeshCli','Write-RecoveryImage')
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -and $statement.Name -notin $skip) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}

function Assert-Condition([bool]$Value, [string]$Message) {
    if (!$Value) { throw "Failed: $Message" }
}
function Assert-Error([scriptblock]$Operation, [string]$Expected) {
    try { $null = & $Operation }
    catch {
        if ($_.Exception.Message -like "*$Expected*") { return }
        throw
    }
    throw "No expected error: $Expected"
}

$dir = Join-Path ([IO.Path]::GetTempPath()) ('RelayPilot-Test-' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $dir 'RelayPilotMeshSSH'
$system = $dir
$standaloneDir = $dir
$sshd = Join-Path $dir 'mock-sshd.exe'
$keygen = Join-Path $dir 'mock-keygen.exe'
$defaultConfig = Join-Path $dir 'default'
$defaultTemplate = Join-Path $dir 'template'
$receipt = Join-Path $root 'windows-template.stamp'
$stateFile = Join-Path $root 'state.json'
$pendingFile = Join-Path $root 'prepared.json'
$recoveryFile = Join-Path $root 'recovery.json'
$recoveryExe = Join-Path $root 'recovery.exe'
$recoveryName = 'RelayPilotMeshRecovery'
$config = Join-Path $root 'sshd_config'
$pair = Join-Path $root 'pair.pub'
$hostKey = Join-Path $root 'host_ed25519'
$command = '"' + $sshd + '" -f "' + $config + '"'
$stockRule = 'mock-stock'
$rule = 'mock-ssh'
$temporaryRule = 'mock-pair'
$id = 'a' * 32
$header = [byte[]](0,0,0,11) + [Text.Encoding]::ASCII.GetBytes('ssh-ed25519') + [byte[]](0,0,0,32)
$pubA = 'ssh-ed25519 ' + [Convert]::ToBase64String($header + ([byte[]]@(1) * 32))
$pubB = 'ssh-ed25519 ' + [Convert]::ToBase64String($header + ([byte[]]@(2) * 32))
$inputData = @{
    localId='A'; localIp='100.64.0.2'; peerId='B'; peerIp='100.64.0.3'
    program = Join-Path $dir 'mock.exe'; listener=$true; session=$id; user='alice'
}
$status = '{"CurrentTailnet":{"Name":"lab.example"},"Self":{"ID":"A","UserID":7,"TailscaleIPs":["100.64.0.2"]},"Peer":{"nodekey:1":{"Online":true,"Expired":false,"ID":"B","TailscaleIPs":["100.64.0.3"]}}}' | ConvertFrom-Json
$inputData.scope='6312eb616feb99d9ad9b26375dda17b6247d2f2338292ba924646bdbc991e32a'
$inputData.image=[Convert]::ToBase64String([byte[]](77,90)+([byte[]]@(1)*1024))
$db = @{
    marker=''; rules=@{}; route='Tailscale Tunnel'; service=$null; installed=@()
    failStart=$false; failInstall=$false; account='sid-alice'; occupied=$false
    phases=@(); installCalls=@(); recovery=$null; unattended=$false
}

# Mocks for every elevated effect. No real process is launched.
function Get-MeshStatus { $status }
function Get-MeshRoute { @{ Alias='Tailscale'; Description=$db.route; Address='100.64.0.2' } }
function Set-MeshMarker([string]$Value) { $db.marker = $Value }
function Assert-TrustedOpenSsh {}
function Assert-ServerConfig {}
$db.source = 'Local'
$db.aliasMismatch = $false
function Resolve-MeshLocalSid { if ($db.aliasMismatch) {return 'different'}; return $db.account }
function Get-LocalUser { @{ Name='Alice'; Enabled=$true; PrincipalSource=$db.source; SID=@{Value=$db.account} } }
function Invoke-MeshCli($Arguments) {
    switch ($Arguments) {
        'debug prefs' {
            @{ControlURL='https://control.example/'; RouteAll=$false; CorpDNS=$false; ExitNodeID=''; ExitNodeIP=''
              ForceDaemon=$db.unattended; ShieldsUp=$db.blocked} | ConvertTo-Json -Compress
        }
        'set --unattended=true' { $db.unattended=$true }
        'set --unattended=false' { $db.unattended=$false }
        default { throw 'Unexpected Tailscale command' }
    }
}
function Write-RecoveryImage([byte[]]$Bytes) { [IO.File]::WriteAllBytes($recoveryExe,$Bytes) }
function New-Service($Name,$DisplayName,$StartupType,$BinaryPathName) {
    if ($Name -ne $recoveryName -or $StartupType -ne 'Automatic' -or $db.recovery) { throw 'Unexpected service creation' }
    $db.recovery=@{PathName=$BinaryPathName; DisplayName=$DisplayName; StartName='LocalSystem'; StartMode='Auto'; State='Stopped'}
    if ($db.collision) { throw 'mock existing service' }
}
function Get-CimInstance($ClassName,$Filter) {
    if ($Filter -eq "Name='RelayPilotMeshRecovery'") { return $db.recovery }
    return $db.service
}
function Invoke-CimMethod($InputObject, $MethodName, $Arguments) {
    if ($MethodName -eq 'Delete' -and $InputObject.State -eq 'Stopped' -and $InputObject.DisplayName -eq 'RelayPilot SSH Recovery') {
        $db.recovery=$null
        return @{ReturnValue=0}
    }
    if ($MethodName -eq 'Delete' -and $InputObject.State -eq 'Stopped' -and $InputObject.DisplayName -eq 'RelayPilot OpenSSH Server') {
        $db.service = $null
        return @{ ReturnValue=0 }
    }
    if ($MethodName -ne 'Change' -or $InputObject.State -ne 'Stopped') { throw 'Unexpected service operation' }
    $db.service.PathName = $Arguments.PathName
    @{ ReturnValue=0 }
}
function Start-Service($Name) {
    if ($Name -eq $recoveryName) {
        if ($db.failRecovery) { throw 'mock recovery failure' }
        $db.recovery.State='Running'
        return
    }
    if ($db.failStart) { throw 'mock start failure' }
    $db.service.State='Running'
    if (![IO.File]::Exists($defaultConfig)) { [IO.File]::Copy($defaultTemplate, $defaultConfig) }
}
function Stop-Service($Name) {
    if ($Name -eq $recoveryName) { $db.recovery.State='Stopped' }
    else { $db.service.State='Stopped' }
}
function Get-NetTCPConnection {
    if ($db.occupied) { [pscustomobject]@{LocalPort=22; OwningProcess=66} }
    if ($db.service.State -eq 'Running') {
        [pscustomobject]@{LocalPort=22; OwningProcess=123; LocalAddress='100.64.0.2'}
    }
}
function Get-WindowsCapability([switch]$Online,$Name) {
    if ($Name -in $db.installed) { @{State='Installed'} } else { @{State='NotPresent'} }
}
function Write-MeshProgress($Phase,$Percent) {
    $db.phases += [pscustomobject]@{ Phase=$Phase; Percent=$Percent }
}
function Invoke-MeshCapabilityInstall($Name,$Phase) {
    if (!$Phase) { throw 'Missing capability phase' }
    $db.installCalls += $Name
    if ($Name -eq 'OpenSSH.Server~~~~0.0.1.0' -and $db.failInstall) {
        throw [Runtime.InteropServices.COMException]::new('Mock install failed',-2146498529)
    }
    $db.installed += $Name
    if ($Name -eq 'OpenSSH.Server~~~~0.0.1.0') {
        $db.service = @{ StartName='LocalSystem'; PathName=$sshd; StartMode='Manual'; State='Stopped'; ProcessId=123 }
        $db.rules[$stockRule]=[pscustomobject]@{Name=$stockRule; Enabled='True'}
    }
    @{ RestartNeeded=$false }
}
function Add-WindowsCapability { throw 'Add-WindowsCapability must not be called.' }
function Install-MeshStandalone {
    $db.downloaded = $true
    if ($db.race) { $db.rules[$stockRule]=[pscustomobject]@{Name=$stockRule; Enabled='True'} }
}
function Assert-MeshStandalone { if (!$db.downloaded) { throw 'Runtime changed' } }
function New-StandaloneService {
    Assert-StandaloneAvailable
    $db.service = @{ StartName='LocalSystem'; PathName=$command; StartMode='Manual'; State='Stopped'; ProcessId=123; DisplayName='RelayPilot OpenSSH Server' }
}
function Get-NetFirewallRule { $db.rules.Values }
function New-NetFirewallRule($Name,$DisplayName,$PolicyStore,$Enabled,$Direction,$Action,$Profile,
    $InterfaceAlias,$Program,$Protocol,$LocalPort,$LocalAddress,$RemoteAddress) {
    if ($Name -notin @($temporaryRule,$rule) -or $PolicyStore -ne 'PersistentStore' -or
        $InterfaceAlias -ne 'Tailscale' -or $LocalAddress -ne '100.64.0.2' -or $RemoteAddress -ne '100.64.0.3' -or
        $LocalPort -ne 22 -or $Protocol -ne 'TCP') { throw 'Unexpected firewall scope' }
    $db.rules[$Name] = [pscustomobject]@{}
    foreach ($key in $PSBoundParameters.Keys) { $db.rules[$Name] | Add-Member -NotePropertyName $key -NotePropertyValue $PSBoundParameters[$key] }
}
function Enable-NetFirewallRule($Name) { $db.rules[$Name].Enabled = 'True' }
function Disable-NetFirewallRule($Name) { $db.rules[$Name].Enabled = 'False' }
function Remove-NetFirewallRule($Name) { $db.rules.Remove($Name) }
function Get-NetFirewallAddressFilter { process { $_ } }
function Get-NetFirewallPortFilter { process { $_ } }
function Get-NetFirewallApplicationFilter { process { $_ } }
function Get-NetFirewallInterfaceFilter { process { $_ } }
function New-ManagedDirectory { $null = [IO.Directory]::CreateDirectory($root) }
function Assert-ProtectedItem([string]$Path) {
    if (!$Path.StartsWith($dir + '\') -or !(Test-Path -LiteralPath $Path)) { throw 'Invalid mock path' }
}
function Write-NewProtectedFile([string]$Path,[string]$Data) {
    if (!$Path.StartsWith($root + '\') -or [IO.File]::Exists($Path)) { throw 'Refusing an overwrite' }
    [IO.File]::WriteAllText($Path, $Data)
}
function New-MeshHostKey {
    Write-NewProtectedFile $hostKey 'mock-private'
    Write-NewProtectedFile "$hostKey.pub" $pubA
    return $pubA
}
function Invoke-TestAction([string]$Action) {
    $data = $inputData.Clone()
    $data.action = $Action
    if ($Action -eq 'commit') { $data.peerKey = $pubB }
    $output = Invoke-MeshManaged ($data | ConvertTo-Json | ConvertFrom-Json) | ConvertTo-Json -Compress
    if ($Action -eq 'prepare') { Assert-Condition ($output -ceq ('{"hostKey":"' + $pubA + '"}')) 'one host public key only' }
    else { Assert-Condition ($output -ceq '{}') "single JSON reply for $Action" }
}

$null = [IO.Directory]::CreateDirectory($dir)
try {
    [IO.File]::WriteAllText($inputData.program,'mock executable')
    [IO.File]::WriteAllText($defaultTemplate,'mock template')
    foreach ($directory in @($true,$false)) {
        $acl = New-MeshSecurity -Directory:$directory
        Assert-Condition (Test-MeshSecurity $acl) 'protected ACL'
        $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))
        Assert-Condition (!(Test-MeshSecurity $acl)) 'reject insecure owner'
    }
    Assert-Error { Get-MeshEd25519 ($pubA + [char]10 + $pubB) } 'exactly one'
    Assert-Error { Get-MeshEd25519 ('ssh-ed25519 ' + 'A' * 68) } 'Invalid Ed25519'
    Assert-Error { Get-MeshUserId ('alice' + [char]10 + 'bad') } 'Unsupported local'
    $db.source = 'MicrosoftAccount'
    Assert-Condition ((Get-MeshUserId 'alice') -ceq $db.account) 'verified Microsoft-linked SAM account'
    $db.aliasMismatch = $true
    Assert-Error { Get-MeshUserId 'alice' } 'Cannot verify the local'
    $db.aliasMismatch = $false
    $db.source = 'AzureAD'
    Assert-Error { Get-MeshUserId 'alice' } 'enabled local Windows'
    $db.source = 'Local'
    Assert-Error { Invoke-MeshManaged @{action='unexpected'} } 'Unsupported SSH'
    Assert-Error { Invoke-MeshManaged @{action='abort';session='not-hex'} } 'Invalid pairing'
    Assert-Error { Invoke-TestAction 'commit' } 'No matching'
    [IO.File]::Copy($defaultTemplate, $defaultConfig)
    Assert-Error { Invoke-TestAction 'prepare' } 'Existing sshd_config'
    [IO.File]::Delete($defaultConfig)
    $db.route = 'aTrust Tunnel'
    Assert-Error { Invoke-TestAction 'prepare' } 'wrong-route'
    $db.route = 'Tailscale Tunnel'
    $db.occupied = $true
    Assert-Error { Invoke-TestAction 'prepare' } 'already in use'
    $db.occupied = $false
    Assert-Condition (!$db.installed) 'no changes on unsafe setup'
    $status.Peer.'nodekey:1'.Online=$false
    Assert-Error { Invoke-TestAction 'prepare' } 'peer-offline'
    $status.Peer.'nodekey:1'.Online=$true

    $pipeline = [PowerShell]::Create()
    try {
        $null = $pipeline.AddScript('Write-Progress -Activity Test -PercentComplete 47; Start-Sleep -Milliseconds 1050; @{RestartNeeded=$false}')
        $sample = Invoke-MeshProgressPipeline $pipeline 'server'
        Assert-Condition ($db.phases.Count -eq 1 -and $db.phases[0].Percent -eq 47 -and $sample.RestartNeeded -eq $false) 'real progress stream isolated from result'
        $db.phases=@()
    } finally { $pipeline.Dispose() }

    & {
        function Get-Content {
            "2026-12-13 12:35:55, Error DISM API: PID=$PID TID=42 DismAddCapabilityInternal(hr:0x800f081f)"
            "2026-12-13 12:35:55, Error DISM API: PID=$($PID+1) TID=7 DismAddCapabilityInternal(hr:0x800f0954)"
        }
        $localized = @{ Exception = [Exception]::new('Missing installation source') }
        Assert-Condition ((Get-MeshCapabilityError $localized '2026-12-13 12:26:14') -eq '0x800f081f') 'match only our DISM process'
        Assert-Condition (!(Get-MeshCapabilityError $localized '2026-12-13 12:36:00')) 'ignore a previous attempt'
    }

    $db.failInstall=$true
    Assert-Error { Invoke-TestAction 'prepare' } 'OpenSSH.Server*0x800F081F'
    Assert-Condition (!$db.marker -and !$db.service -and !$db.rules.Count -and !$db.downloaded) 'no automatic fallback on missing source'
    Assert-Condition (($db.phases.Phase -join ',') -eq 'client,server') 'component progress'
    Assert-Condition ('OpenSSH.Server~~~~0.0.1.0' -notin $db.installed) 'failed server install leaves no sshd'
    $db.failInstall = $false
    $db.installed = @()
    $db.installCalls = @()
    $db.phases = @()

    Invoke-TestAction 'prepare'
    Assert-Condition (($db.installed -join ',') -ceq 'OpenSSH.Client~~~~0.0.1.0,OpenSSH.Server~~~~0.0.1.0') 'client and server'
    Assert-Condition ($db.phases.Count) 'progress reports install phases'
    Assert-Condition ($db.marker -eq 'prepared' -and $db.rules[$temporaryRule].Program -eq $inputData.program) 'temporary rule'
    Assert-Condition ($db.rules[$stockRule].Enabled -eq 'False' -and $db.service.State -eq 'Stopped') 'no unrestricted service'
    Assert-Error { Invoke-TestAction 'prepare' } 'already exists'
    Assert-Error { Invoke-TestAction 'start' } 'unfinished'
    Assert-Error { Invoke-MeshManaged @{action='abort';session=('b'*32)} } 'no longer current'
    $inputData.peerId='C'
    Assert-Error { Invoke-TestAction 'commit' } 'details changed'
    $inputData.peerId='B'
    Invoke-TestAction 'abort'
    Invoke-TestAction 'abort'
    Assert-Condition (!$db.marker -and !(Test-Path $root) -and $db.rules.Count -eq 1 -and $db.rules[$stockRule].Enabled -eq 'False') 'fresh installation aborted safely'

    $db.rules[$stockRule].Enabled='True'
    $inputData.listener=$false
    Invoke-TestAction 'prepare'
    Assert-Condition (!$db.rules[$temporaryRule]) 'non-listener has no inbound rule'
    Invoke-TestAction 'undo'
    Assert-Condition ($db.rules[$stockRule].Enabled -eq 'True') 'restore previous firewall preference'
    $inputData.listener=$true
    Invoke-TestAction 'prepare'
    $db.failStart=$true
    Assert-Error { Invoke-TestAction 'commit' } 'mock start failure'
    $db.failStart=$false
    Assert-Condition (!$db.marker -and $db.service.PathName -eq $sshd -and $db.rules.Count -eq 1) 'failure rolls back service and firewall'

    Invoke-TestAction 'prepare'
    Invoke-TestAction 'commit'
    Assert-Condition ($db.marker -eq 'installed' -and $db.service.State -eq 'Running' -and $db.service.PathName -eq $command) 'managed service'
    Assert-Condition (!$db.rules[$temporaryRule] -and $db.rules[$rule].Program -eq $sshd) 'restricted rule replaces temporary one'
    Assert-Condition ([IO.File]::ReadAllText($pair).Trim() -ceq $pubB) 'exact peer key'
    $lines = [IO.File]::ReadAllLines($config)
    foreach ($line in @('AuthenticationMethods publickey','PasswordAuthentication no','ListenAddress 100.64.0.2','AllowUsers alice@100.64.0.3')) {
        Assert-Condition ($lines -ccontains $line) "config $line"
    }
    Assert-Error { Invoke-TestAction 'commit' } 'already installed'
    $db.service.State='Stopped'
    $db.account='replacement'
    Assert-Error { Invoke-TestAction 'start' } 'account changed'
    $db.account='sid-alice'
    $db.rules[$rule].RemoteAddress='Any'
    Assert-Error { Invoke-TestAction 'start' } 'scope changed'
    $db.rules[$rule].RemoteAddress='100.64.0.3'
    Invoke-TestAction 'start'
    Invoke-TestAction 'start'
    Assert-Condition ($db.service.State -eq 'Running') 'start after reboot'
    $peer = $status.Peer.'nodekey:1'
    $peer.Online=$false
    $db.service.State='Stopped'
    Invoke-TestAction 'start'
    Assert-Condition ($db.service.State -eq 'Running') 'an offline partner does not block a verified local listener'
    $db.service.State='Stopped'
    $db.collision=$true
    Assert-Error { Invoke-TestAction 'enable-recovery' } 'mock existing service'
    Assert-Condition ($db.recovery -and !$db.unattended -and $db.service.State -eq 'Stopped') 'rollback never removes a service created by another installer'
    $db.recovery=$null
    $db.collision=$false
    $db.failRecovery=$true
    Assert-Error { Invoke-TestAction 'enable-recovery' } 'mock recovery failure'
    Assert-Condition (!$db.unattended -and !$db.recovery -and !(Test-Path $recoveryFile) -and !(Test-Path $recoveryExe)) 'failure restores original preferences and removes the helper'
    Assert-Condition ($db.service.State -eq 'Stopped') 'failed enrollment rolls back a newly started SSH listener'
    Invoke-TestAction 'start'
    Assert-Error { Invoke-TestAction 'enable-recovery' } 'mock recovery failure'
    Assert-Condition ($db.service.State -eq 'Running') 'failed enrollment preserves an existing listener'
    $db.failRecovery=$false
    Invoke-TestAction 'enable-recovery'
    Assert-Condition ($db.unattended -and $db.recovery.State -eq 'Running' -and $db.service.StartMode -eq 'Manual') 'separate startup helper'
    $db.recovery=$null
    Invoke-TestAction 'enable-recovery'
    Assert-Condition ($db.recovery.State -eq 'Running') 'resume interrupted registration without resetting the original unattended preference'
    $db.recovery=$null
    [IO.File]::Delete($recoveryExe)
    Invoke-TestAction 'enable-recovery'
    Assert-Condition ($db.recovery.State -eq 'Running' -and (Test-Path $recoveryExe)) 'resume enrollment interrupted before writing the helper'
    $db.service.State='Stopped'
    $peer.ID='other'
    Assert-Error { Invoke-TestAction 'resume' } 'identity changed'
    $peer.ID='B'
    $peer.Expired=$true
    Assert-Error { Invoke-TestAction 'resume' } 'peer-offline'
    $peer.Expired=$false
    $status.Self.UserID=9
    Assert-Error { Invoke-TestAction 'resume' } 'account or controller changed'
    $status.Self.UserID=7
    $db.blocked=$true
    Assert-Error { Invoke-TestAction 'resume' } 'incoming connection'
    $db.blocked=$false
    $db.unattended=$false
    Assert-Error { Invoke-TestAction 'resume' } 'unattended mode is off'
    Assert-Condition (!$db.unattended -and $db.service.State -eq 'Stopped') 'background checks never override user settings'
    $db.unattended=$true
    Invoke-TestAction 'resume'
    Assert-Condition ($db.service.State -eq 'Running') 'resume after cold boot while peer is offline'
    $db.recovery.DisplayName='changed'
    Assert-Error { Invoke-TestAction 'disable-recovery' } 'ownership changed'
    $db.recovery.DisplayName='RelayPilot SSH Recovery'
    $peer.ID='removed'
    Invoke-TestAction 'disable-recovery'
    Assert-Condition (!$db.unattended -and !$db.recovery -and $db.service.State -eq 'Running') 'disable keeps the active SSH session'
    $peer.ID='B'
    $peer.Online=$true
    Invoke-TestAction 'abort'
    Assert-Condition (!$db.marker -and $db.service.State -eq 'Stopped' -and $db.service.PathName -eq $sshd -and $db.rules.Count -eq 1) 'rollback after peer failed commit'
    Invoke-TestAction 'prepare'
    Invoke-TestAction 'commit'
    $db.service.State='Stopped'
    [IO.File]::AppendAllText($config,'changed')
    Assert-Error { Invoke-TestAction 'start' } 'configuration changed'
    Invoke-TestAction 'undo'
    Invoke-TestAction 'prepare'
    Invoke-TestAction 'commit'
    $db.service.State='Stopped'
    $old = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json |
        Select-Object original,restoreRule,localId,localIp,peerId,peerIp,configHash,pairHash
    [IO.File]::Delete($stateFile)
    Assert-Error { Invoke-TestAction 'undo' } 'records are missing'
    [IO.File]::WriteAllText($stateFile, ($old | ConvertTo-Json))
    Invoke-TestAction 'start'
    Assert-Condition ($db.service.State -eq 'Running') 'start the previous preview configuration'
    Invoke-TestAction 'undo'
    $db.marker = 'installed'
    Invoke-TestAction 'undo'
    Assert-Condition (!$db.marker) 'cleanup stale status without touching a service'
    Assert-Condition ((Get-ChildItem -LiteralPath $root -Force).Name -eq 'windows-template.stamp') 'only template receipt retained'

    $inputData.standalone = $true
    [IO.File]::WriteAllText((Join-Path $dir 'sshd_config_default'),'different standalone template')
    Assert-Error { Invoke-TestAction 'prepare' } 'cannot replace'
    Assert-Condition (!$db.downloaded) 'preserve a pre-existing service'
    $db.rules=@{}
    $db.service=$null
    $db.installed=@('OpenSSH.Client~~~~0.0.1.0')
    $db.installCalls=@()
    $db.race=$true
    Assert-Error { Invoke-TestAction 'prepare' } 'cannot replace'
    Assert-Condition ($db.rules[$stockRule].Enabled -eq 'True' -and !$db.marker) 'do not touch stock rule added during download'
    $db.race=$false
    $db.rules=@{}
    Invoke-TestAction 'prepare'
    Assert-Condition ($db.downloaded -and !$db.service -and !$db.installCalls.Count) 'no server before confirmation, no Windows server installation'
    $inputData.standalone = $false
    Assert-Error { Invoke-TestAction 'commit' } 'choice changed'
    Invoke-TestAction 'abort'
    $inputData.standalone = $true
    Invoke-TestAction 'prepare'
    $db.failStart=$true
    Assert-Error { Invoke-TestAction 'commit' } 'mock start failure'
    Assert-Condition (!$db.service -and !$db.marker -and !$db.rules.Count) 'standalone rollback'
    $db.failStart=$false
    Invoke-TestAction 'prepare'
    Invoke-TestAction 'commit'
    Assert-Condition ($db.service.State -eq 'Running' -and $db.rules[$rule].Program -eq (Join-Path $dir 'sshd.exe')) 'scoped standalone server'
    Assert-Condition ([IO.File]::ReadAllText($config).Contains('/sftp-server.exe"')) 'explicit standalone SFTP binary'
    $db.service.State='Stopped'
    $db.downloaded=$false
    Assert-Error { Invoke-TestAction 'start' } 'Runtime changed'
    $db.downloaded=$true
    Invoke-TestAction 'start'
    $db.service.DisplayName='Other service'
    Assert-Error { Invoke-TestAction 'start' } 'ownership changed'
    Assert-Error { Invoke-TestAction 'undo' } 'ownership changed'
    $db.service.DisplayName='RelayPilot OpenSSH Server'
    $db.unattended=$true
    Invoke-TestAction 'enable-recovery'
    $db.service.State='Stopped'
    Invoke-TestAction 'resume'
    Invoke-TestAction 'undo'
    Assert-Condition ($db.unattended -and !$db.recovery -and !(Test-Path $recoveryFile) -and !(Test-Path $recoveryExe)) 'undo preserves a pre-existing unattended setting'
    Assert-Condition (!$db.service -and !$db.marker -and !$db.rules.Count) 'standalone undo removes the owned service'
    Invoke-TestAction 'prepare'
    Invoke-TestAction 'commit'
    Invoke-TestAction 'enable-recovery'
    $saved=[IO.File]::ReadAllText($recoveryFile)
    [IO.File]::Delete($recoveryFile)
    $partial=Invoke-MeshManaged @{action='undo'}
    Assert-Condition ($partial.cleanupIncomplete -and !$db.service -and !$db.recovery -and !$db.rules.Count -and
        !(Test-Path $pair) -and (Test-Path $stateFile) -and (Test-Path $recoveryExe) -and $db.marker) 'missing recovery record does not block revocation or report a clean uninstall'
    [IO.File]::WriteAllText($recoveryFile,$saved)
    Invoke-TestAction 'undo'
    Assert-Condition (!$db.marker -and !(Test-Path $recoveryFile) -and !(Test-Path $stateFile)) 'retry after recovering the protected record'
    Write-Output "PASS managed SSH offline on PowerShell $($PSVersionTable.PSVersion)"
} finally {
    [IO.File]::Delete((Join-Path $dir 'sshd_config_default'))
    foreach ($leaf in @($pair,$config,$pendingFile,$stateFile,$hostKey,"$hostKey.pub",$receipt,$defaultConfig,$defaultTemplate,$inputData.program,$recoveryFile,$recoveryExe)) {
        if ($leaf.StartsWith($dir + '\') -and [IO.File]::Exists($leaf)) { [IO.File]::Delete($leaf) }
    }
    if ([IO.Directory]::Exists($root)) { [IO.Directory]::Delete($root,$false) }
    [IO.Directory]::Delete($dir,$false)
}
