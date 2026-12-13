#requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ReportA,
    [Parameter(Mandatory)][string]$ReportB,
    [ValidateSet('None','Tun','Campus','Uplink')][string]$RequireChange = 'None',
    [switch]$RequireBothVpn
)
$ErrorActionPreference = 'Stop'
$a = Get-Content -Raw -LiteralPath $ReportA | ConvertFrom-Json -AsHashtable
$b = Get-Content -Raw -LiteralPath $ReportB | ConvertFrom-Json -AsHashtable

function Test-Authenticated($Row) {
    return $Row.version -eq 1 -and !$Row.failure -and $Row.tailscale -eq 'passed' -and
        $Row.peer -eq 'passed' -and $Row.peerRoute -eq 'passed' -and
        $Row.publicKeyLogin -eq 'passed' -and $Row.heartbeats -ge 1
}

function Test-ObservedChange($Row, $Other) {
    if ($Row.continuity -ne 'passed' -or $Other.continuity -ne 'passed' -or
        $Row.samples.Count -lt 2 -or $Other.samples.Count -lt 2) { return $false }
    $start = [datetimeoffset]$Other.samples[0].atUtc
    $end = [datetimeoffset]$Other.samples[-1].atUtc
    $before = $null
    foreach ($sample in $Row.samples) {
        $at = [datetimeoffset]$sample.atUtc
        if ($at -lt $start -or $at -gt $end) { continue }
        $changed = $RequireChange -in $sample.changes
        if ($null -ne $before -and $before -ne $changed) { return $true }
        $before = $changed
    }
    return $false
}

$samePair = $a.side -ceq 'A' -and $b.side -ceq 'B' -and $a.selfTag -cmatch '\A[A-F0-9]{16}\z' -and
    $b.selfTag -cmatch '\A[A-F0-9]{16}\z' -and $a.selfTag -cne $b.selfTag -and
    $a.selfTag -ceq $b.peerTag -and $b.selfTag -ceq $a.peerTag
$bothWays = $samePair -and (Test-Authenticated $a) -and (Test-Authenticated $b)
$bothVpn = $bothWays -and $a.publicRoute -eq 'tun' -and $a.campusRoute -eq 'campus' -and
    $b.publicRoute -eq 'tun' -and $b.campusRoute -eq 'campus'
$transition = 'not-tested'
if ($RequireChange -ne 'None' -and $bothWays) {
    $seen = (Test-ObservedChange $a $b) -or (Test-ObservedChange $b $a)
    $transition = if ($seen) { 'passed' } else { 'not-observed' }
}
$ok = $bothWays -and (!$RequireBothVpn -or $bothVpn) -and ($RequireChange -eq 'None' -or $transition -eq 'passed')
[ordered]@{
    samePair = $samePair; bothDirectionsVerified = $bothWays; bothVpnRoutesAtStart = $bothVpn
    bothListenersMeshOnly = $samePair -and $a.sshd -eq 'mesh-only' -and $b.sshd -eq 'mesh-only'
    requiredChange = $RequireChange; overlappingContinuity = $transition; passed = $ok
} | ConvertTo-Json
if (!$ok) { exit 1 }
