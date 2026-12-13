$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Get-BestIndex([string] $Address) {
    $route = Find-NetRoute -RemoteIPAddress $Address -ErrorAction SilentlyContinue |
        Where-Object { $_.DestinationPrefix } | Select-Object -First 1
    if ($route) { return [int]$route.InterfaceIndex }
    return -1
}

$adapters = @(Get-NetAdapter | Where-Object Status -eq 'Up')
$campus = @($adapters | Where-Object {
    $_.InterfaceDescription -in @('aTrust Tunnel','Sangfor aTrust VNIC')
} | ForEach-Object { [int]$_.InterfaceIndex })
$campusState = 'inactive'
$prefixes = @()
if ($campus.Count -gt 0) {
    $campusState = if ($campus -contains (Get-BestIndex '202.119.32.7')) { 'connected' } else { 'conflict' }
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
@{
    paths = $paths
    campus = $campusState
    prefixes = $prefixes
    ssh = $sshState
    verified = ($verified.Count -gt 0)
} | ConvertTo-Json -Depth 4 -Compress
