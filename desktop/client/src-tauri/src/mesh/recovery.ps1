# This file is embedded in both signed-in setup and the noninteractive Windows
# service. Only the former can request a change to Tailscale preferences.
function Get-RecoveryNetwork($State, [string]$Scope, [switch]$LocalOnly) {
    $status = Get-MeshStatus
    if ($status.Self.ID -cne $State.localId) { throw 'Tailscale identity changed.' }
    if (!$LocalOnly) {
        $node = Get-MeshNode $status $State.peerIp -AllowOfflinePeer
        if ($node.PeerId -cne $State.peerId -or $node.LocalIp -cne $State.localIp) {
            throw 'Tailscale identity changed.'
        }
    }
    $prefs = Invoke-MeshCli 'debug prefs' | ConvertFrom-Json
    if ($prefs.ControlURL -isnot [string] -or !$prefs.ControlURL -or $prefs.LoggedOut) {
        throw 'Cannot verify the Tailscale controller.'
    }
    if (!$LocalOnly -and ($prefs.RouteAll -isnot [bool] -or $prefs.RouteAll -or $prefs.CorpDNS -isnot [bool] -or $prefs.CorpDNS -or
        $prefs.ExitNodeID -cne '' -or $prefs.ExitNodeIP -cne '' -or $prefs.AutoExitNode -or
        $prefs.AdvertiseRoutes -or $status.ExitNodeStatus -or $prefs.ShieldsUp -or $prefs.RunSSH)) {
        throw 'Check Tailscale DNS, routes, exit node and incoming connection settings.'
    }
    $account = if ($null -ne $status.Self.UserID) { 'Some(' + [uint64]$status.Self.UserID + ')' } else { 'None' }
    $tailnet = [string]$status.CurrentTailnet.Name
    if (!$tailnet -and $account -eq 'None') { throw 'Cannot verify the Tailscale account.' }
    # Must match client::identity_scope, including Rust's Option formatting.
    $identity = $prefs.ControlURL.TrimEnd('/') + [char]0 + $account + [char]0 + $tailnet
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity))) }
    finally { $sha.Dispose() }
    if ($Scope -cne $digest.Replace('-', '').ToLowerInvariant()) { throw 'Tailscale account or controller changed.' }
    if ($null -ne $prefs.ForceDaemon -and $prefs.ForceDaemon -isnot [bool]) {
        throw 'Invalid unattended mode setting.'
    }
    return [bool]$prefs.ForceDaemon
}

function Get-RecoveryService {
    $svc = Get-CimInstance Win32_Service -Filter "Name='RelayPilotMeshRecovery'" -ErrorAction Stop
    if ($svc -and ($svc.PathName -cne ('"' + $recoveryExe + '"') -or $svc.StartName -ne 'LocalSystem' -or
        $svc.DisplayName -cne 'RelayPilot SSH Recovery' -or $svc.StartMode -ne 'Auto')) {
        throw 'Recovery service ownership changed. Refusing to modify another service.'
    }
    return $svc
}

function Read-RecoveryRecord($State) {
    Assert-ProtectedItem $recoveryFile
    $record = [IO.File]::ReadAllText($recoveryFile) | ConvertFrom-Json
    Assert-MeshSession $State
    if ($record.session -cne $State.session -or $record.scope -cnotmatch '\A[a-f0-9]{64}\z' -or
        $record.hash -cnotmatch '\A[A-F0-9]{64}\z' -or $record.restore -isnot [bool]) {
        throw 'Recovery authorization does not match this SSH pairing.'
    }
    return $record
}

function Assert-RecoveryImage($Record) {
    Assert-ProtectedItem $recoveryExe
    if ((Get-FileHash -LiteralPath $recoveryExe).Hash -cne $Record.hash) {
        throw 'SSH recovery executable changed.'
    }
}

function Write-RecoveryImage([byte[]]$Bytes) {
    $stream = [IO.FileStream]::new($recoveryExe,'CreateNew','Write','None',4096,'None',(New-MeshSecurity))
    try {
        try { $stream.Write($Bytes,0,$Bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
    } catch { [IO.File]::Delete($recoveryExe); throw }
}

function Remove-RecoveryService {
    $svc = Get-RecoveryService
    if (!$svc) { return }
    if ($svc.State -ne 'Stopped') { Stop-Service -Name $recoveryName -ErrorAction Stop }
    $svc = Get-RecoveryService
    if (!$svc -or $svc.State -ne 'Stopped' -or (Invoke-CimMethod -InputObject $svc -MethodName Delete).ReturnValue -ne 0) {
        throw 'Could not remove the SSH recovery service.'
    }
}

function Disable-MeshRecovery($State, [switch]$Revoke, [switch]$SkipService) {
    if ($Revoke) { Remove-RecoveryService }
    $record = Read-RecoveryRecord $State
    $exists = Test-Path -LiteralPath $recoveryExe
    if ($exists) { Assert-RecoveryImage $record }
    if (!$Revoke -and !$SkipService) { Remove-RecoveryService }
    if ($exists) { [IO.File]::Delete($recoveryExe) }
    $warning = $false
    if ($record.restore) {
        # Revoking server access must also work when the network is offline.
        # Never change an unrelated Windows user's Tailscale profile.
        try {
            if (Get-RecoveryNetwork $State $record.scope -LocalOnly) {
                $null = Invoke-MeshCli 'set --unattended=false'
                if (Get-RecoveryNetwork $State $record.scope -LocalOnly) { $warning = $true }
            }
        } catch { $warning = $true }
    }
    [IO.File]::Delete($recoveryFile)
    if ($warning) { return @{checkUnattended=$true} }
    return @{}
}

function Enable-MeshRecovery($State, $Request) {
    Assert-MeshSession $State
    if ($State.localId -cne $Request.localId -or $State.peerId -cne $Request.peerId -or
        $State.peerIp -cne $Request.peerIp -or !$State.sid -or !$State.user -or !$State.hostHash) {
        throw 'Select the matching completed SSH pairing before enabling recovery.'
    }
    if (Get-RecoveryService) {
        throw 'Recovery is already configured. Turn it off before enabling again.'
    }
    $unattended = Get-RecoveryNetwork $State $Request.scope
    $bytes = [Convert]::FromBase64String($Request.image)
    if ($bytes.Length -lt 1024 -or $bytes.Length -gt 8388608 -or $bytes[0] -ne 77 -or $bytes[1] -ne 90) {
        throw 'Invalid bundled recovery executable.'
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
    $record = @{session=$State.session; scope=$Request.scope; hash=$hash; restore=!$unattended}
    # A power loss can leave a protected record but no registered service.
    # Continue only the same pairing and build, keeping the original opt-out.
    $recorded = Test-Path -LiteralPath $recoveryFile
    if ($recorded) {
        $previous = Read-RecoveryRecord $State
        if ($previous.scope -cne $record.scope -or $previous.hash -cne $record.hash) {
            throw 'Incomplete SSH recovery belongs to a different network or build.'
        }
        $record = $previous
    }
    $exists = Test-Path -LiteralPath $recoveryExe
    if ($exists) {
        if (!$recorded) { throw 'Missing protected SSH recovery record.' }
        Assert-RecoveryImage $record
    }
    $installed = $false
    $started = $null
    try {
        if (!$recorded) {
            Write-NewProtectedFile $recoveryFile ($record | ConvertTo-Json -Compress)
            $recorded = $true
        }
        if (!$exists) { Write-RecoveryImage $bytes }
        Assert-RecoveryImage $record
        if (!$unattended) {
            $null = Invoke-MeshCli 'set --unattended=true'
            if (!(Get-RecoveryNetwork $State $record.scope)) { throw 'Tailscale unattended mode was not enabled.' }
        }
        $started = Start-MeshServer $State -AllowOfflinePeer -Report
        $null = New-Service -Name $recoveryName -DisplayName 'RelayPilot SSH Recovery' -BinaryPathName ('"' + $recoveryExe + '"') -StartupType Automatic -ErrorAction Stop
        $installed = $true
        if (!(Get-RecoveryService)) { throw 'Recovery service was not installed.' }
        Start-Service -Name $recoveryName -ErrorAction Stop
        if ((Get-RecoveryService).State -ne 'Running') { throw 'Recovery service did not start.' }
    } catch {
        $failure = $_
        try {
            if ($recorded) {
                $result = Disable-MeshRecovery $State -SkipService:(!$installed)
                if ($result.checkUnattended) { throw 'Recovery failed. Check the Tailscale unattended mode setting.' }
            }
        } finally {
            if ($started) {
                $current = Get-StockService
                if ($current.PathName -eq $command -and $current.ProcessId -eq $started -and $current.State -eq 'Running') {
                    Stop-Service -Name sshd -ErrorAction Stop
                }
            }
        }
        throw $failure
    }
}

function Resume-MeshServer($State) {
    $record = Read-RecoveryRecord $State
    Assert-RecoveryImage $record
    if ((Get-RecoveryService).State -ne 'Running') { throw 'SSH recovery is not active.' }
    if (!(Get-RecoveryNetwork $State $record.scope)) { throw 'Tailscale unattended mode is off.' }
    Start-MeshServer $State -AllowOfflinePeer
}
