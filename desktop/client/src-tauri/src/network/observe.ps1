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
if ($campus.Count -gt 0) {
    $campusState = if ($campus -contains (Get-BestIndex '202.119.32.7')) { 'connected' } else { 'conflict' }
}
