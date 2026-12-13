#requires -Version 7.4
[CmdletBinding()]
param(
    [ValidateSet('A','B')][string]$Side = 'A',
    [string]$PeerIp,
    [ValidatePattern('\A[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\z')][string]$RemoteUser,
    [string]$IdentityFile,
    [string]$PeerHostPublicKey,
    [ValidateSet('Windows','Unix')][string]$RemoteShell = 'Windows',
    [ValidateRange(0,3600)][int]$ObserveSeconds = 0,
    [ValidateSet('None','Tun','Campus','Uplink')][string]$RequireChange = 'None',
    [string]$OutFile
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\Mesh.Common.ps1"

function Get-RouteKind([string]$Destination) {
    try {
        $via = Get-MeshRoute $Destination
        if ($via.Description -in @('aTrust Tunnel','Sangfor aTrust VNIC')) { return 'campus' }
        if ($via.Description -match '^(Meta|Mihomo|Clash|RelayPilot)( Tunnel)?( #\d+)?$') { return 'tun' }
        if ($via.Description -match '^Tailscale') { return 'tailscale' }
        return 'other'
    } catch { return 'unknown' }
}

function Get-LinkState {
    $uplink = $null
    try {
        $physical = @(Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | ForEach-Object ifIndex)
        $route = Get-NetRoute -PolicyStore ActiveStore -DestinationPrefix '0.0.0.0/0' |
            Where-Object { $_.InterfaceIndex -in $physical } |
            Sort-Object @{Expression={ $_.RouteMetric + $_.InterfaceMetric }},InterfaceIndex |
            Select-Object -First 1
        if ($route) { $uplink = "$($route.InterfaceIndex)/$($route.NextHop)" }
    } catch {}
    return @{ public = Get-RouteKind '1.1.1.1'; campus = Get-RouteKind '202.119.32.7'; uplink = $uplink }
}

function Get-LocalSshState([string]$LocalIp) {
    try {
        $svc = Get-CimInstance Win32_Service -Filter "Name='sshd'"
        if (!$svc) { return 'missing' }
        if ($svc.State -ne 'Running') { return 'stopped' }
        $bound = @(Get-NetTCPConnection -State Listen |
            Where-Object { $_.LocalPort -eq 22 -and $_.OwningProcess -eq $svc.ProcessId })
        if (!$bound.Count) { return 'no-listener' }
        if (!$LocalIp) { return 'running-unverified' }
        if ($bound.Count -eq 1 -and $bound[0].LocalAddress -ceq $LocalIp) { return 'mesh-only' }
        return 'other-binding'
    } catch { return 'unknown' }
}

function Start-MeshProbe($Node, [string]$HostFile, [string]$Identity) {
    $ssh = Join-Path ([Environment]::GetFolderPath('System')) 'OpenSSH\ssh.exe'
    if (!(Test-Path -LiteralPath $ssh -PathType Leaf)) { throw 'client-missing' }
    $psi = [Diagnostics.ProcessStartInfo]::new($ssh)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
    $shell = if ($RemoteShell -eq 'Windows') { 'cmd.exe /Q /D' } else { 'sh' }
    $known = $HostFile.Replace('\','/')
    if ($known -match '[%$"]') { throw 'invalid-temp-path' }
    foreach ($arg in @(
        '-F','none','-T','-b',$Node.LocalIp,'-i',$Identity,
        '-o','BatchMode=yes','-o','PreferredAuthentications=publickey','-o','IdentitiesOnly=yes',
        '-o','StrictHostKeyChecking=yes','-o','UpdateHostKeys=no','-o','GlobalKnownHostsFile=none',
        '-o',('UserKnownHostsFile="' + $known + '"'),'-o','HostKeyAlgorithms=ssh-ed25519',
        '-o','ConnectTimeout=8','-o','ServerAliveInterval=5','-o','ServerAliveCountMax=3',
        '-o','ClearAllForwardings=yes','-l',$RemoteUser,$Node.PeerIp,$shell
    )) { $psi.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::Start($psi)
    $process.BeginErrorReadLine()
    return $process
}

function Add-Sample($State, $Initial, [int]$At) {
    $changes = @()
    foreach ($key in @('public','campus','uplink')) {
        if (!$Initial[$key] -or !$State[$key] -or $Initial[$key] -eq 'unknown' -or $State[$key] -eq 'unknown') {
            continue
        }
        if ($Initial[$key] -eq $State[$key]) { continue }
        if ($key -eq 'public' -and 'tun' -in @($Initial.public, $State.public)) { $changes += 'Tun' }
        if ($key -eq 'campus' -and 'campus' -in @($Initial.campus, $State.campus)) { $changes += 'Campus' }
        if ($key -eq 'uplink') { $changes += 'Uplink' }
    }
    $report.samples += [ordered]@{
        elapsed = $At; atUtc = [DateTime]::UtcNow.ToString('o')
        publicRoute = $State.public; campusRoute = $State.campus; changes = $changes
    }
    if ($RequireChange -in $changes) { $report.transition = 'passed' }
}

$report = [ordered]@{
    version = 1; side = $Side; startedUtc = [DateTime]::UtcNow.ToString('o')
    selfTag = $null; peerTag = $null; tailscale = 'not-tested'; peer = 'not-tested'
    peerRoute = 'not-tested'; sshd = 'unknown'; publicRoute = 'unknown'; campusRoute = 'unknown'
    publicKeyLogin = 'not-tested'; continuity = 'not-tested'; transition = 'not-tested'
    expectedChange = $RequireChange; requestedSeconds = $ObserveSeconds
    heartbeats = 0; samples = @(); failure = $null
}

function Invoke-MeshValidation {
    $initial = Get-LinkState
    $report.publicRoute = $initial.public
    $report.campusRoute = $initial.campus
    $report.sshd = Get-LocalSshState ''
    $report.tailscale = 'failed'
    $status = Get-MeshStatus
    $report.tailscale = 'passed'
    $report.selfTag = Get-MeshTag $status.Self.ID
    $local = @($status.Self.TailscaleIPs | Where-Object { Test-MeshIPv4 $_ })
    if ($local.Count -eq 1) { $report.sshd = Get-LocalSshState $local[0] }
    $login = $RemoteUser -or $IdentityFile -or $PeerHostPublicKey -or $ObserveSeconds -or $RequireChange -ne 'None'
    if ($login -and (!$PeerIp -or !$RemoteUser -or !$IdentityFile -or !$PeerHostPublicKey)) {
        throw 'incomplete-login-options'
    }
    if ($RequireChange -ne 'None' -and $ObserveSeconds -lt 15) { throw 'short-observation' }
    if (!$PeerIp) { return }
    $report.peer = 'failed'
    $node = Get-MeshNode $status $PeerIp
    $report.peer = 'passed'
    $report.peerTag = Get-MeshTag $node.PeerId
    $report.peerRoute = 'failed'
    $null = Assert-MeshRoute $node
    $report.peerRoute = 'passed'
    if (!$login) { return }
    $key = Read-MeshPublicKey $PeerHostPublicKey
    $identity = Get-Item -LiteralPath $IdentityFile
    if ($identity.PSIsContainer -or $identity.FullName -match '[%$"]') { throw 'invalid-identity-path' }
    $dir = [IO.Directory]::CreateTempSubdirectory('RelayPilot-Mesh-')
    $known = Join-Path $dir.FullName 'known_hosts'
    $session = $null
    try {
        [IO.File]::WriteAllText($known, "$PeerIp $($key.Key)" + [char]10)
        $session = Start-MeshProbe $node $known $identity.FullName
        $report.publicKeyLogin = 'failed'
        Send-MeshHeartbeat $session $RemoteShell
        $report.publicKeyLogin = 'passed'
        $report.heartbeats++
        if (!$ObserveSeconds) { return }
        $first = Get-LinkState
        $report.continuity = 'failed'
        Send-MeshHeartbeat $session $RemoteShell
        $report.heartbeats++
        Add-Sample $first $first 0
        [Console]::Error.WriteLine('SSH established. Apply the selected network change now.')
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Seconds 3
            $state = Get-LinkState
            $report.tailscale = 'failed'
            $now = Get-MeshStatus
            $report.tailscale = 'passed'
            $report.peer = 'failed'
            $next = Get-MeshNode $now $PeerIp
            if ($next.PeerId -cne $node.PeerId -or $next.LocalId -cne $node.LocalId -or
                $next.LocalIp -cne $node.LocalIp) { throw 'identity-changed' }
            $report.peer = 'passed'
            $report.peerRoute = 'failed'
            $null = Assert-MeshRoute $next
            $report.peerRoute = 'passed'
            Send-MeshHeartbeat $session $RemoteShell
            $report.heartbeats++
            Add-Sample $state $first ([int]$timer.Elapsed.TotalSeconds)
        } while ($timer.Elapsed.TotalSeconds -lt $ObserveSeconds)
        $report.continuity = 'passed'
        if ($RequireChange -ne 'None' -and $report.transition -ne 'passed') { throw 'transition-not-observed' }
    } finally {
        try { Stop-MeshProbe $session }
        finally {
            if ([IO.File]::Exists($known)) { [IO.File]::Delete($known) }
            $dir.Delete()
        }
    }
}

try {
    Invoke-MeshValidation
} catch {
    $reason = $_.Exception.Message
    if ($reason -cnotmatch '\A[a-z]+(?:-[a-z]+)+\z') { $reason = 'local-check-error' }
    $report.failure = $reason
}
$output = $report | ConvertTo-Json -Depth 6
if ($OutFile) {
    $stream = [IO.File]::Open($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile),
        [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try { $stream.Write([Text.Encoding]::UTF8.GetBytes($output)) } finally { $stream.Dispose() }
}
$output
if ($report.failure) { exit 1 }
if ($report.publicKeyLogin -ne 'passed') { exit 2 }
