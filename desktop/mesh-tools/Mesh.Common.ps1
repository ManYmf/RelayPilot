#requires -Version 7.4

function Test-MeshIPv4([string]$Address) {
    $ip = $null
    return [IPAddress]::TryParse($Address, [ref]$ip) -and $ip.ToString() -ceq $Address -and
        $ip.AddressFamily -eq 'InterNetwork' -and $ip.GetAddressBytes()[0] -eq 100 -and
        $ip.GetAddressBytes()[1] -in (64..127) -and $Address -ne '100.100.100.100'
}

function Get-MeshStatus {
    $exe = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tailscale\tailscale.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'tailscale-missing' }
    $psi = [Diagnostics.ProcessStartInfo]::new($exe, 'status --json')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    $p = [Diagnostics.Process]::Start($psi)
    try {
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit(6000)) { $p.Kill($true); throw 'tailscale-timeout' }
        if ($p.ExitCode -ne 0) { throw 'tailscale-unavailable' }
        $status = $outTask.GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable -Depth 64
        if ($status.BackendState -ne 'Running' -or $status.Self.Online -isnot [bool] -or
            !$status.Self.Online -or !$status.Self.ID) { throw 'self-offline' }
        return $status
    } finally { $p.Dispose() }
}

function Get-MeshNode($Status, [string]$PeerIp) {
    if (!(Test-MeshIPv4 $PeerIp)) { throw 'invalid-ip' }
    $local = @($Status.Self.TailscaleIPs | Where-Object { Test-MeshIPv4 $_ })
    if ($local.Count -ne 1 -or !$Status.Self.ID) { throw 'missing-local-ip' }
    if ($PeerIp -ceq $local[0]) { throw 'self' }
    $remote = @($Status.Peer.Values | Where-Object { $_.TailscaleIPs -ccontains $PeerIp })
    if ($remote.Count -ne 1 -or !$remote[0].ID -or $remote[0].ID -ceq $Status.Self.ID) {
        throw 'unknown-or-ambiguous-peer'
    }
    if ($remote[0].Online -isnot [bool] -or !$remote[0].Online -or $remote[0].Expired) {
        throw 'peer-offline'
    }
    [pscustomobject]@{ LocalIp = $local[0]; LocalId = $Status.Self.ID; PeerIp = $PeerIp; PeerId = $remote[0].ID }
}

function Get-MeshRoute([string]$Destination) {
    $best = @(Find-NetRoute -RemoteIPAddress $Destination -ErrorAction Stop)
    $route = @($best | Where-Object DestinationPrefix)
    $source = @($best | Where-Object IPAddress)
    if ($route.Count -ne 1 -or $source.Count -ne 1 -or
        $route[0].InterfaceIndex -ne $source[0].InterfaceIndex) { throw 'ambiguous-route' }
    $adapter = Get-NetAdapter -InterfaceIndex $route[0].InterfaceIndex -ErrorAction Stop
    if ($adapter.Status -ne 'Up') { throw 'adapter-down' }
    [pscustomobject]@{
        Alias = $adapter.Name
        Description = $adapter.InterfaceDescription
        Address = $source[0].IPAddress
    }
}

function Assert-MeshRoute($Node) {
    $via = Get-MeshRoute $Node.PeerIp
    if ($via.Description -notmatch '^Tailscale(?: Tunnel)?(?: #\d+)?$' -or
        $via.Address -cne $Node.LocalIp) { throw 'wrong-route' }
    return $via
}

function Get-MeshTag([string]$Id) {
    $digest = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Id))
    return [Convert]::ToHexString($digest).Substring(0, 16)
}

function Read-MeshPublicKey([string]$Path) {
    $file = Get-Item -LiteralPath $Path -ErrorAction Stop
    if ($file.Length -gt 4096 -or $file.Extension -ne '.pub' -or $file.PSIsContainer) { throw 'invalid-public-key-file' }
    $record = [IO.File]::ReadAllText($file.FullName).Trim()
    if ($record -cnotmatch '\Assh-ed25519[ \t]+([A-Za-z0-9+/]{68})(?:[ \t]+[^\r\n]*)?\z') {
        throw 'expected-one-ed25519-public-key'
    }
    $encoded = $Matches[1]
    $blob = [Convert]::FromBase64String($encoded)
    if ($blob.Length -ne 51 -or [Convert]::ToHexString($blob[0..18]) -cne '0000000B7373682D6564323535313900000020') {
        throw 'invalid-ed25519-key'
    }
    $hash = [Security.Cryptography.SHA256]::HashData($blob)
    [pscustomobject]@{
        Key = "ssh-ed25519 $encoded"
        Fingerprint = 'SHA256:' + [Convert]::ToBase64String($hash).TrimEnd('=')
    }
}

function New-MeshSecurity([switch]$Directory) {
    if ($Directory) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $inherit = 'ContainerInherit,ObjectInherit'
    } else {
        $acl = [Security.AccessControl.FileSecurity]::new()
        $inherit = 'None'
    }
    $acl.SetAccessRuleProtection($true, $false)
    $admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $acl.SetOwner($admins)
    foreach ($identity in @($admins, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $identity, 'FullControl', $inherit, 'None', 'Allow'))
    }
    return $acl
}

function Test-MeshSecurity($Acl) {
    $sid = [Security.Principal.SecurityIdentifier]
    if (!$Acl.AreAccessRulesProtected -or $Acl.GetOwner($sid).Value -ne 'S-1-5-32-544') { return $false }
    $rules = $Acl.GetAccessRules($true, $true, $sid)
    if ($rules.Count -ne 2) { return $false }
    foreach ($id in @('S-1-5-32-544','S-1-5-18')) {
        if (!($rules | Where-Object {
            $_.IdentityReference.Value -eq $id -and $_.AccessControlType -eq 'Allow' -and
            $_.FileSystemRights -eq 'FullControl' -and !$_.IsInherited
        })) { return $false }
    }
    return $true
}

function Get-MeshTemplateStamp([string]$DefaultPath, [string]$TemplatePath) {
    foreach ($path in @($DefaultPath, $TemplatePath)) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf) -or
            ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ((Get-Item -LiteralPath (Split-Path -Parent $path) -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Cannot verify the original Windows OpenSSH template. Preserve the existing SSH installation.'
        }
    }
    $info = Get-Item -LiteralPath $DefaultPath -Force
    $hash = (Get-FileHash -LiteralPath $TemplatePath -Algorithm SHA256).Hash
    if ($info.Length -ne (Get-Item -LiteralPath $TemplatePath).Length -or
        (Get-FileHash -LiteralPath $DefaultPath -Algorithm SHA256).Hash -cne $hash) {
        throw 'The system sshd_config differs from the Windows template. Preserve the existing SSH installation.'
    }
    return "$hash/$($info.CreationTimeUtc.Ticks)/$($info.LastWriteTimeUtc.Ticks)"
}

function Get-MeshServerConfig($Node, [string]$Account, [string]$Root) {
    if ($Account -cnotmatch '\A[a-z0-9_][a-z0-9._-]{0,19}\z' -or
        !(Test-MeshIPv4 $Node.LocalIp) -or !(Test-MeshIPv4 $Node.PeerIp) -or
        $Node.LocalIp -eq $Node.PeerIp) { throw 'invalid-account-or-node' }
    $folder = $Root.Replace('\', '/')
    if ($folder -cnotmatch '\A[A-Za-z]:/[A-Za-z0-9_ /.-]+\z') { throw 'unexpected-install-path' }
    return @"
AddressFamily inet
Port 22
ListenAddress $($Node.LocalIp)
HostKey "$folder/host_ed25519"
AllowUsers $Account@$($Node.PeerIp)
AuthenticationMethods publickey
PasswordAuthentication no
PubkeyAuthentication yes
AuthorizedKeysFile "$folder/pair.pub"
AllowAgentForwarding no
AllowTcpForwarding local
PermitOpen localhost:* 127.0.0.1:* [::1]:*
Subsystem sftp sftp-server.exe
"@
}

function Send-MeshHeartbeat($Process, [string]$RemoteShell) {
    $token = 'mesh-' + [guid]::NewGuid().ToString('N')
    $Process.StandardInput.NewLine = [string][char]10
    if ($RemoteShell -eq 'Windows') { $Process.StandardInput.WriteLine('@echo off & echo.') }
    $Process.StandardInput.WriteLine("echo $token")
    $Process.StandardInput.Flush()
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt 15000) {
        $line = $Process.StandardOutput.ReadLineAsync()
        if (!$line.Wait([Math]::Max(1, 15000 - $clock.ElapsedMilliseconds))) { break }
        if ($null -eq $line.Result) { break }
        if ($line.Result.Trim() -ceq $token) { return }
    }
    throw 'heartbeat-failed'
}

function Stop-MeshProbe($Process) {
    if (!$Process) { return }
    try {
        try { $Process.StandardInput.Close() } catch [IO.IOException] {}
        if (!$Process.WaitForExit(1000)) { $Process.Kill($true) }
    } finally { $Process.Dispose() }
}
