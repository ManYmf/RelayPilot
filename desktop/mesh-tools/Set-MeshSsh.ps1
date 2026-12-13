#requires -Version 7.4
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High', DefaultParameterSetName='ShowIdentity')]
param(
    [Parameter(ParameterSetName='ShowIdentity')][switch]$ShowIdentity,
    [Parameter(Mandatory,ParameterSetName='Enable')][switch]$Enable,
    [Parameter(Mandatory,ParameterSetName='Enable')][string]$PeerIp,
    [Parameter(Mandatory,ParameterSetName='Enable')][string]$PeerId,
    [Parameter(Mandatory,ParameterSetName='Enable')][string]$LocalUser,
    [Parameter(Mandatory,ParameterSetName='Enable')][string]$PeerPublicKey,
    [Parameter(Mandatory,ParameterSetName='Enable')][string]$PeerKeyFingerprint,
    [Parameter(Mandatory,ParameterSetName='Start')][switch]$Start,
    [Parameter(Mandatory,ParameterSetName='Undo')][switch]$Undo
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\Mesh.Common.ps1"

if ($PSCmdlet.ParameterSetName -eq 'ShowIdentity') {
    $self = (Get-MeshStatus).Self
    [pscustomobject]@{ Id = $self.ID; IPv4 = @($self.TailscaleIPs | Where-Object { Test-MeshIPv4 $_ }) }
    return
}

$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or ![Environment]::Is64BitProcess) {
    throw 'Run from an elevated 64-bit PowerShell 7 console.'
}

$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'RelayPilotMeshSSH'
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

function Get-StockService {
    $item = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if (!$item -or $item.StartName -ne 'LocalSystem' -or $item.StartMode -ne 'Manual') {
        throw 'Requires the built-in OpenSSH Server service in manual mode. No installation or service conversion is performed.'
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
    foreach ($exe in @($sshd,$keygen)) {
        $sign = Get-AuthenticodeSignature -LiteralPath $exe
        if ($sign.Status -ne 'Valid' -or $sign.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
            throw 'A trusted Windows OpenSSH binary is required.'
        }
    }
}

function Assert-ProtectedItem([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        !(Test-MeshSecurity ([IO.FileSystemAclExtensions]::GetAccessControl($item)))) {
        throw 'The owner or permissions of a RelayPilot SSH item changed. Inspect the managed directory before continuing.'
    }
}

function Write-NewProtectedFile([string]$Path, [string]$Content) {
    $stream = [IO.FileSystemAclExtensions]::Create([IO.FileInfo]::new($Path), 'CreateNew',
        'Write', 'None', 4096, 'None', (New-MeshSecurity))
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($Content)) }
    finally { $stream.Dispose() }
    Assert-ProtectedItem $Path
}

function Assert-UnconfiguredServer {
    $svc = Get-StockService
    Assert-StockPath $svc.PathName
    $systemFolder = Split-Path -Parent $defaultConfig
    if ((Test-Path -LiteralPath $systemFolder) -and
        ((Get-Item -LiteralPath $systemFolder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The Windows SSH data folder is redirected. Leave the existing installation untouched.'
    }
    if ($svc.State -ne 'Stopped' -or (Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 22)) {
        throw 'Requires a stopped, unconfigured Windows OpenSSH Server and an unused TCP port 22.'
    }
    if (!(Test-Path -LiteralPath $root)) {
        if (Test-Path -LiteralPath $defaultConfig) {
            throw 'An existing sshd_config has no RelayPilot receipt. Keep the current installation and configure it separately.'
        }
        return
    }
    Assert-ProtectedItem $root
    $files = @(Get-ChildItem -LiteralPath $root -Force)
    if ($files.Count -ne 1 -or $files[0].FullName -ne $receipt -or $files[0].PSIsContainer) {
        throw 'RelayPilot SSH is already configured or has unmanaged files. Check the directory before using -Undo.'
    }
    Assert-ProtectedItem $receipt
    if ([IO.File]::ReadAllText($receipt) -cne (Get-MeshTemplateStamp $defaultConfig $defaultTemplate)) {
        throw 'The original Windows sshd_config has changed since setup. Re-pairing cancelled. Keep the current SSH installation.'
    }
}

function Remove-PairFiles {
    foreach ($file in @($pair,$config,"$hostKey.pub",$hostKey,$stateFile)) {
        if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
    }
    if (!(Test-Path -LiteralPath $receipt)) { [IO.Directory]::Delete($root, $false) }
}

function Undo-MeshServer($State) {
    Assert-StockPath $State.original
    $svc = Get-StockService
    if ($svc.PathName -eq $command) {
        if ($svc.State -ne 'Stopped') { Stop-Service -Name sshd -ErrorAction Stop }
        Set-ServerPath $State.original
    } elseif ($svc.PathName -ne $State.original -or $svc.State -ne 'Stopped') {
        throw 'Service ownership changed. Do not overwrite the new configuration.'
    }
    $managed = @(Get-NetFirewallRule -PolicyStore PersistentStore | Where-Object Name -eq $rule)
    if ($managed.Count) { Remove-NetFirewallRule -Name $rule -PolicyStore PersistentStore }
    if ($State.restoreRule) { Enable-NetFirewallRule -Name $stockRule -PolicyStore PersistentStore }
    Remove-PairFiles
}

function Start-MeshServer($State) {
    $svc = Get-StockService
    if ($svc.PathName -ne $command -or $svc.State -ne 'Stopped') { throw 'Expected a stopped, RelayPilot-managed sshd.' }
    foreach ($path in @($root,$stateFile,$config,$pair,$hostKey,"$hostKey.pub")) { Assert-ProtectedItem $path }
    if ((Get-FileHash -LiteralPath $config).Hash -cne $State.configHash -or
        (Get-FileHash -LiteralPath $pair).Hash -cne $State.pairHash) { throw 'Managed files changed.' }
    $node = Get-MeshNode (Get-MeshStatus) $State.peerIp
    if ($node.PeerId -cne $State.peerId -or $node.LocalId -cne $State.localId -or $node.LocalIp -cne $State.localIp) {
        throw 'Tailscale identity changed.'
    }
    $null = Assert-MeshRoute $node
    if (Get-NetFirewallRule -PolicyStore ActiveStore | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' }) {
        throw 'Default unrestricted firewall rule is enabled.'
    }
    if (!(Get-NetFirewallRule -Name $rule -PolicyStore ActiveStore | Where-Object Enabled -eq 'True')) {
        throw 'Scope-limited firewall rule is not active.'
    }
    if (Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq 22) { throw 'TCP port 22 is already in use.' }
    & $sshd -t -f $config
    if ($LASTEXITCODE) { throw 'sshd rejected the configuration.' }
    # Win32 sshd creates the stock ProgramData configuration even with an explicit -f.
    $first = !(Test-Path -LiteralPath $defaultConfig) -and !(Test-Path -LiteralPath $receipt)
    try {
        Start-Service -Name sshd
        for ($i=0; $i -lt 8; $i++) {
            $svc = Get-StockService
            $bindings = @(Get-NetTCPConnection -State Listen | Where-Object OwningProcess -eq $svc.ProcessId)
            if ($svc.State -eq 'Running' -and $bindings.Count -eq 1 -and
                $bindings[0].LocalAddress -ceq $node.LocalIp -and $bindings[0].LocalPort -eq 22) {
                $hostPublic = Read-MeshPublicKey "$hostKey.pub"
                return [pscustomobject]@{ Server = 'mesh-only'; HostPublicKey = $hostPublic.Key; Fingerprint = $hostPublic.Fingerprint }
            }
            Start-Sleep -Milliseconds 300
        }
        throw 'Could not verify a single listener on the Tailscale interface.'
    } catch {
        if ((Get-StockService).PathName -eq $command) { Stop-Service -Name sshd }
        throw
    } finally {
        if ($first -and (Test-Path -LiteralPath $defaultConfig)) {
            try { Write-NewProtectedFile $receipt (Get-MeshTemplateStamp $defaultConfig $defaultTemplate) }
            catch {
                Write-Warning 'Could not verify and record the Windows default template. Automatic re-pairing will be unavailable after -Undo.'
            }
        }
    }
}

if (!$Enable) {
    if (!(Test-Path -LiteralPath $stateFile) -or ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Missing or unsafe RelayPilot configuration directory.'
    }
    Assert-ProtectedItem $root
    Assert-ProtectedItem $stateFile
    $state = Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
    if ($Undo) {
        if ($PSCmdlet.ShouldProcess('RelayPilot pair', 'Stop the managed SSH listener, restore the original service and firewall, delete managed host keys')) {
            Undo-MeshServer $state
        }
    } else {
        Assert-TrustedOpenSsh
        if ($PSCmdlet.ShouldProcess('RelayPilot pair', 'Start the scoped SSH listener')) { Start-MeshServer $state }
    }
    return
}

Assert-TrustedOpenSsh
Assert-UnconfiguredServer
$service = Get-StockService
$account = Get-LocalUser -Name $LocalUser
if (!$account.Enabled -or $account.PrincipalSource -ne 'Local' -or $account.Name.ToLowerInvariant() -cne $LocalUser) {
    throw 'Supply a single enabled local account in lowercase.'
}
$node = Get-MeshNode (Get-MeshStatus) $PeerIp
if ($node.PeerId -cne $PeerId) { throw 'Peer identity mismatch.' }
$via = Assert-MeshRoute $node
if ($via.Alias -notmatch '^Tailscale(?: Tunnel)?(?: #\d+)?$') { throw 'Unexpected Tailscale interface name.' }
$key = Read-MeshPublicKey $PeerPublicKey
if ($key.Fingerprint -cne $PeerKeyFingerprint) { throw 'Peer key fingerprint mismatch.' }
$content = Get-MeshServerConfig $node $LocalUser $root
$rules = @(Get-NetFirewallRule -PolicyStore PersistentStore | Where-Object { $_.Name -in @($rule, $stockRule) })
if ($rules.Name -contains $rule) { throw 'Firewall rule name already in use.' }
$state = [ordered]@{
    original = $service.PathName
    restoreRule = [bool]($rules | Where-Object { $_.Name -eq $stockRule -and $_.Enabled -eq 'True' })
    localIp = $node.LocalIp; localId = $node.LocalId; peerIp = $PeerIp; peerId = $PeerId
}
if (!$PSCmdlet.ShouldProcess("$LocalUser, $PeerIp, $PeerKeyFingerprint", 'Enable key-only Tailscale SSH for this peer')) { return }

Assert-UnconfiguredServer
if (!(Test-Path -LiteralPath $root)) {
    [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($root), (New-MeshSecurity -Directory))
}
Assert-ProtectedItem $root
Write-NewProtectedFile $config ($content + [char]10)
try {
    Write-NewProtectedFile $pair ($key.Key + [char]10)
    & $keygen -q -t ed25519 -N '' -C RelayPilot -f $hostKey
    if ($LASTEXITCODE) { throw 'Host-key generation failed.' }
    foreach ($path in @($hostKey, "$hostKey.pub")) {
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected host key link.' }
        [IO.FileSystemAclExtensions]::SetAccessControl($item, (New-MeshSecurity))
        Assert-ProtectedItem $path
    }
    $state.configHash = (Get-FileHash -LiteralPath $config).Hash
    $state.pairHash = (Get-FileHash -LiteralPath $pair).Hash
    Write-NewProtectedFile $stateFile ($state | ConvertTo-Json)
} catch {
    Remove-PairFiles
    throw
}
try {
    if ($state.restoreRule) { Disable-NetFirewallRule -Name $stockRule -PolicyStore PersistentStore }
    $null = New-NetFirewallRule -Name $rule -DisplayName 'RelayPilot paired SSH' -PolicyStore PersistentStore -Enabled True -Direction Inbound -Action Allow -Profile Any -InterfaceAlias $via.Alias -Program $sshd -Protocol TCP -LocalPort 22 -LocalAddress $node.LocalIp -RemoteAddress $PeerIp
    Set-ServerPath $command
    Start-MeshServer $state
} catch {
    Undo-MeshServer $state
    throw
}
