$ErrorActionPreference = 'Stop'

function Test-NjuEndpoint($DnsName, $Links) {
    foreach ($link in $Links) {
        $af = if ($link.family -eq 4) { 'InterNetwork' } else { 'InterNetworkV6' }
        try { $resolved = [Net.Dns]::GetHostAddresses($DnsName) }
        catch [Net.Sockets.SocketException] { continue }
        $addresses = @($resolved | Where-Object { $_.AddressFamily -eq $af } | Select-Object -First 2)
        foreach ($address in $addresses) {
            $client = [Net.Sockets.TcpClient]::new($address.AddressFamily)
            $tls = $null
            try {
                $index = [int]$link.index
                $level = [Net.Sockets.SocketOptionLevel]::IPv6
                if ($link.family -eq 4) {
                    $level = [Net.Sockets.SocketOptionLevel]::IP
                    $index = [Net.IPAddress]::HostToNetworkOrder($index)
                }
                # IP_UNICAST_IF uses a network-order index for IPv4 and host order for IPv6.
                $client.Client.SetSocketOption($level, [Net.Sockets.SocketOptionName]31, $index)
                $client.Client.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Parse($link.source), 0))
                $client.ReceiveTimeout = 2000
                $client.SendTimeout = 2000
                $pending = $client.BeginConnect($address, 443, $null, $null)
                try {
                    if (-not $pending.AsyncWaitHandle.WaitOne(2000)) { continue }
                    $client.EndConnect($pending)
                } finally { $pending.AsyncWaitHandle.Close() }
                $tls = [Net.Security.SslStream]::new($client.GetStream())
                $tls.AuthenticateAsClient($DnsName)
                return $true
            } catch [Security.Authentication.AuthenticationException] {
                # A certificate or TLS failure cannot establish that we are off campus.
                throw
            } catch [Net.Sockets.SocketException] {
                continue
            } catch [IO.IOException] {
                continue
            } finally {
                if ($null -ne $tls) { $tls.Dispose() }
                $client.Dispose()
            }
        }
    }
    return $false
}

$vpnAdapters = @(Get-NetAdapter | Where-Object {
    $_.Status -eq 'Up' -and $_.InterfaceDescription -in @('aTrust Tunnel', 'Sangfor aTrust VNIC')
} | ForEach-Object ifIndex)
$campusRoute = @(Find-NetRoute -RemoteIPAddress '202.119.32.7' -ErrorAction SilentlyContinue |
    Where-Object { $_.DestinationPrefix -and $vpnAdapters -contains $_.InterfaceIndex })
if ($campusRoute) { '{"state":"vpn"}'; return }

$physical = @(Get-NetAdapter -Physical | Where-Object Status -eq Up | ForEach-Object ifIndex)
$links = @(foreach ($v in @(4,6)) {
    $prefix = if ($v -eq 4) { '0.0.0.0/0' } else { '::/0' }
    $route = Get-NetRoute -PolicyStore ActiveStore -DestinationPrefix $prefix -ErrorAction SilentlyContinue |
        Where-Object { $physical -contains $_.InterfaceIndex } |
        Sort-Object @{Expression={ $_.RouteMetric + $_.InterfaceMetric }},InterfaceIndex | Select-Object -First 1
    if ($route) {
        $source = Get-NetIPAddress -AddressFamily "IPv$v" -InterfaceIndex $route.InterfaceIndex -AddressState Preferred |
            Where-Object { -not $_.SkipAsSource -and $_.IPAddress -notlike 'fe80:*' } | Select-Object -First 1
        if ($source) {
            [ordered]@{index=$route.InterfaceIndex; family=$v; source=$source.IPAddress; gateway=$route.NextHop}
        }
    }
})
if ($links -and (Test-NjuEndpoint 'p.nju.edu.cn' $links)) { '{"state":"campus"}'; return }
if ($links -and (Test-NjuEndpoint 'vpn.nju.edu.cn' $links)) {
    @{state='off'; network=(ConvertTo-Json -InputObject $links -Compress)} | ConvertTo-Json -Compress
    return
}
'{"state":"unknown"}'
