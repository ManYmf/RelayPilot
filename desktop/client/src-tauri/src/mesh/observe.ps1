$prefixes = @()
if ($campus.Count -gt 0) {
    $prefixes = @(Get-NetRoute -InterfaceIndex $campus -PolicyStore ActiveStore |
        ForEach-Object { $_.DestinationPrefix } | Sort-Object -Unique)
}

$local = @($env:RELAY_MESH_LOCAL -split ',' | Where-Object { $_ })
$mesh = @($adapters | Where-Object { $_.InterfaceDescription -match '^Tailscale(?: Tunnel)?( #\d+)?$' } |
    ForEach-Object { [int]$_.InterfaceIndex })
$verified = @()
if ($mesh.Count -gt 0 -and $local.Count -gt 0) {
    $verified = @(Get-NetIPAddress -InterfaceIndex $mesh -AddressState Preferred |
        Where-Object { $local -contains $_.IPAddress } | ForEach-Object { [int]$_.InterfaceIndex })
}
$paths = @{}
foreach ($address in ($env:RELAY_MESH_REMOTE -split ',' | Where-Object { $_ })) {
    $result = @(Find-NetRoute -RemoteIPAddress $address -ErrorAction SilentlyContinue)
    $best = @($result | Where-Object DestinationPrefix)
    $source = @($result | Where-Object IPAddress)
    $paths[$address] = if (!$verified.Count -or $best.Count -ne 1 -or $source.Count -ne 1) { 'unknown' }
        elseif ($verified -contains $best[0].InterfaceIndex -and $source[0].InterfaceIndex -eq $best[0].InterfaceIndex -and
            $local -contains $source[0].IPAddress) { 'ok' } else { 'conflict' }
}
$service = Get-Service -Name sshd -ErrorAction SilentlyContinue
$sshState = if (!$service) { 'missing' } elseif ($service.Status -eq 'Running') { 'running' } else { 'stopped' }
$helper = Get-Service -Name RelayPilotMeshRecovery -ErrorAction SilentlyContinue
$recovery = if (!$helper) { 'off' } elseif ($helper.Status -eq 'Running') { 'running' } else { 'stopped' }
@{
    paths = $paths
    campus = $campusState
    prefixes = $prefixes
    ssh = $sshState
    recovery = $recovery
    verified = ($verified.Count -gt 0)
} | ConvertTo-Json -Depth 4 -Compress
