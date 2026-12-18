#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '..\client\src-tauri\src'
$common = Get-Content -LiteralPath "$source\network\observe.ps1" -Raw -Encoding UTF8
$mesh = [scriptblock]::Create($common + "`n" + (Get-Content -LiteralPath "$source\mesh\observe.ps1" -Raw -Encoding UTF8))
$campus = [scriptblock]::Create($common + "`n" + (Get-Content -LiteralPath "$source\campus\observation.ps1" -Raw -Encoding UTF8))
$route = [scriptblock]::Create($common + "`n" + '$campusState | ConvertTo-Json -Compress')

$env:RELAY_MESH_LOCAL = '100.64.0.5'
$env:RELAY_MESH_REMOTE = '100.64.0.6'
$script:sshReads = 0
function Get-NetAdapter([switch]$Physical) {
    if ($Physical) { throw 'Unexpected endpoint probe' }
    [pscustomobject]@{ InterfaceIndex = 7; Status = 'Up'; InterfaceDescription = 'aTrust Tunnel' }
    [pscustomobject]@{ InterfaceIndex = 12; Status = 'Up'; InterfaceDescription = 'Tailscale' }
}
function Find-NetRoute($RemoteIPAddress) {
    if ($RemoteIPAddress -eq '202.119.32.7') {
        [pscustomobject]@{ DestinationPrefix = '202.119.0.0/16'; InterfaceIndex = $campusIndex }
    } elseif ($RemoteIPAddress -eq $env:RELAY_MESH_REMOTE) {
        [pscustomobject]@{ DestinationPrefix = '100.64.0.6/32'; InterfaceIndex = 12 }
        [pscustomobject]@{ IPAddress = $sourceIp; InterfaceIndex = 12 }
    } else { throw 'Unexpected route request' }
}
function Get-NetRoute($InterfaceIndex, $PolicyStore) {
    [pscustomobject]@{ DestinationPrefix = '10.1.0.0/16'; InterfaceIndex = 7 }
}
function Get-NetIPAddress($InterfaceIndex, $AddressState) {
    [pscustomobject]@{ IPAddress = $env:RELAY_MESH_LOCAL; InterfaceIndex = 12 }
}
function Get-Service($Name) {
    if ($Name -eq 'RelayPilotMeshRecovery') { return [pscustomobject]@{ Status='Stopped' } }
    $script:sshReads++
    [pscustomobject]@{ Status = 'Running' }
}

$campusIndex = 7
$sourceIp = $env:RELAY_MESH_LOCAL
if ((& $route | ConvertFrom-Json) -ne 'connected' -or (& $campus | ConvertFrom-Json).state -ne 'vpn' -or $script:sshReads) {
    throw 'Campus reads must agree without inspecting SSH'
}
$sample = & $mesh | ConvertFrom-Json
if (!$sample.verified -or $sample.campus -ne 'connected' -or $sample.paths.'100.64.0.6' -ne 'ok' -or
    $sample.ssh -ne 'running' -or $sample.recovery -ne 'stopped' -or $sample.prefixes -notcontains '10.1.0.0/16' -or $script:sshReads -ne 1) {
    throw 'Mesh inspection lost a verified route or a protected prefix'
}
$campusIndex = 3
$sourceIp = '100.64.0.9'
$sample = & $mesh | ConvertFrom-Json
if ($sample.paths.'100.64.0.6' -ne 'conflict' -or $sample.campus -ne 'conflict' -or
    (& $route | ConvertFrom-Json) -ne 'conflict' -or (& $campus | ConvertFrom-Json).state -ne 'conflict') {
    throw 'Conflicting routes must prevent a positive status and off-campus detection'
}
Write-Output 'PASS shared campus and mesh observations'
