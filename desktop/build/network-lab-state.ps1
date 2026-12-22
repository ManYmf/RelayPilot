#Requires -Version 7.0
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

function Get-LabStateDigest([object] $Value) {
    $json = ConvertTo-Json -InputObject $Value -Depth 8 -Compress
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($json))
        return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Get-LabProxyDigest {
    $policy = 'HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Microsoft\Windows\CurrentVersion\Internet Settings'
    $perUser = [Microsoft.Win32.Registry]::GetValue($policy, 'ProxySettingsPerUser', 1) -ne 0
    $hive = if ($perUser) { 'HKEY_CURRENT_USER' } else { 'HKEY_LOCAL_MACHINE' }
    $key = "$hive\Software\Microsoft\Windows\CurrentVersion\Internet Settings"
    $values = [ordered]@{ perUser = $perUser }
    foreach ($name in 'ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL', 'AutoDetect') {
        $values[$name] = [Microsoft.Win32.Registry]::GetValue($key, $name, $null)
    }
    # WinINet stores the active PAC and auto-detect flags after a volatile write counter.
    $settings = [Microsoft.Win32.Registry]::GetValue("$key\Connections", 'DefaultConnectionSettings', $null)
    if ($null -ne $settings) {
        if ($settings -isnot [byte[]] -or $settings.Length -lt 12) { throw 'Invalid WinINet settings.' }
        $values.flags = [BitConverter]::ToUInt32($settings, 8) -band 15
    }
    return Get-LabStateDigest $values
}

try {
    $stage = 'processes'
    $processes = @(Get-CimInstance -Query @'
SELECT Name, ProcessId FROM Win32_Process WHERE Name = 'RelayPilotDesk.exe'
OR Name = 'verge-mihomo.exe' OR Name = 'verge-mihomo-alpha.exe' OR Name = 'clash-verge-service.exe'
'@ | Sort-Object Name, ProcessId | Select-Object Name, ProcessId)
    $desktop = @($processes | Where-Object Name -eq 'RelayPilotDesk.exe')
    $cores = @($processes | Where-Object Name -in 'verge-mihomo.exe', 'verge-mihomo-alpha.exe')

    $stage = 'services'
    $services = @(Get-CimInstance -Query @'
SELECT Name, State, ProcessId FROM Win32_Service WHERE Name = 'relaypilot_preview_service'
OR Name = 'relaypilot_preview_service_dev' OR Name = 'RelayPilotMeshRecovery'
'@ | Sort-Object Name | Select-Object Name, State, ProcessId)

    $stage = 'systemProxy'
    $proxy = Get-LabProxyDigest

    $stage = 'tunnelInterfaces'
    $namespace = 'root/StandardCimv2'
    $adapters = @(Get-CimInstance -Namespace $namespace -Query @'
SELECT InterfaceIndex, InterfaceDescription, InterfaceType, InterfaceAdminStatus, InterfaceOperationalStatus
FROM MSFT_NetAdapter
'@ | Where-Object {
        $_.InterfaceIndex -gt 0 -and ($_.InterfaceType -in 23, 131 -or
            $_.InterfaceDescription -match 'Wintun|WireGuard|Mihomo|Clash|RelayPilot|Tailscale|aTrust|Sangfor|TAP-Windows')
    } | Sort-Object InterfaceIndex |
        Select-Object InterfaceIndex, InterfaceDescription, InterfaceType, InterfaceAdminStatus, InterfaceOperationalStatus)
    $indices = @($adapters | ForEach-Object { [uint32]$_.InterfaceIndex })
    $filter = ($indices | ForEach-Object { "InterfaceIndex = $_" }) -join ' OR '
    $ipInterfaces = @()
    if ($filter) {
        $ipFields = 'InterfaceIndex', 'AddressFamily', 'ConnectionState', 'InterfaceMetric', 'NlMtu'
        $ipInterfaces = @(Get-CimInstance -Namespace $namespace -ClassName MSFT_NetIPInterface -Filter $filter -Property $ipFields |
            Sort-Object InterfaceIndex, AddressFamily | Select-Object -Property $ipFields)
    }

    $stage = 'routes'
    # Lease lifetimes, last-use state and other counters change without route edits.
    $routeFilter = "DestinationPrefix = '0.0.0.0/0' OR DestinationPrefix = '::/0'"
    if ($filter) { $routeFilter += " OR $filter" }
    $routeFields = 'InterfaceIndex', 'DestinationPrefix', 'NextHop', 'RouteMetric', 'InterfaceMetric', 'Protocol'
    $routes = @(Get-CimInstance -Namespace $namespace -ClassName MSFT_NetRoute -Filter $routeFilter -Property $routeFields |
        Sort-Object -Property $routeFields | Select-Object -Property $routeFields)
    $defaults = @($routes | Where-Object DestinationPrefix -in '0.0.0.0/0', '::/0')
    $tunnelRoutes = @($routes | Where-Object { $_.InterfaceIndex -in $indices })

    $stage = 'dns'
    # Resolver priority is significant, so sort interfaces but keep each server list in order.
    $dns = @(Get-CimInstance -Namespace $namespace -ClassName MSFT_DNSClientServerAddress -Property InterfaceIndex, AddressFamily, ServerAddresses |
        Sort-Object InterfaceIndex, AddressFamily | Select-Object InterfaceIndex, AddressFamily, ServerAddresses)

    $stage = 'digest'
    $result = [ordered]@{
        desktopProcesses = Get-LabStateDigest $desktop
        coreProcesses = Get-LabStateDigest $cores
        services = Get-LabStateDigest ([ordered]@{
            processes = @($processes | Where-Object Name -eq 'clash-verge-service.exe')
            status = $services
        })
        systemProxy = $proxy
        defaultRoutes = Get-LabStateDigest $defaults
        tunnelInterfaces = Get-LabStateDigest ([ordered]@{ adapters = $adapters; ip = $ipInterfaces })
        tunnelRoutes = Get-LabStateDigest $tunnelRoutes
        dns = Get-LabStateDigest $dns
    }
    ConvertTo-Json -InputObject $result -Compress
} catch {
    throw "Network lab state unavailable ($stage)."
}
