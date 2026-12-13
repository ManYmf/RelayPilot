#requires -Version 7.4
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\Mesh.Common.ps1"

function Assert-Condition([bool]$Value, [string]$Context) {
    if (!$Value) { throw "Failed: $Context" }
}

function Assert-Rejected([scriptblock]$Operation, [string]$Expected) {
    try { $null = & $Operation }
    catch {
        if ($_.Exception.Message -ceq $Expected) { return }
        throw
    }
    throw "Did not reject $Expected"
}

$peer = @{ ID = 'nodeB'; Online = $true; TailscaleIPs = @('100.64.0.2','fd7a:115c:a1e0::2') }
$status = @{
    Self = @{ ID = 'nodeA'; TailscaleIPs = @('100.64.0.1') }
    Peer = @{ 'nodekey:1' = $peer }
} | ConvertTo-Json -Depth 5 | ConvertFrom-Json -AsHashtable
$node = Get-MeshNode $status '100.64.0.2'
Assert-Condition ($node.PeerId -ceq 'nodeB' -and $node.LocalIp -ceq '100.64.0.1') 'identity'
foreach ($bad in @('100.63.0.1','100.128.0.1','100.100.100.100','100.064.0.2','100.64.0.2/32','::1','127.0.0.1','-oProxyCommand=bad')) {
    Assert-Rejected { Get-MeshNode $status $bad } 'invalid-ip'
}
Assert-Rejected { Get-MeshNode $status '100.64.0.1' } 'self'
Assert-Rejected { Get-MeshNode $status '100.64.0.3' } 'unknown-or-ambiguous-peer'
$status.Peer.duplicate = $peer
Assert-Rejected { Get-MeshNode $status '100.64.0.2' } 'unknown-or-ambiguous-peer'
$status.Peer.Remove('duplicate')
foreach ($online in @($false,$null,'true')) {
    $status.Peer['nodekey:1'].Online = $online
    Assert-Rejected { Get-MeshNode $status '100.64.0.2' } 'peer-offline'
}

function Get-MeshRoute { return @{ Description='Meta Tunnel'; Address='100.64.0.1' } }
Assert-Rejected { Assert-MeshRoute $node } 'wrong-route'
function Get-MeshRoute { return @{ Description='Tailscale Tunnel'; Address='100.64.0.4' } }
Assert-Rejected { Assert-MeshRoute $node } 'wrong-route'
function Get-MeshRoute { return @{ Description='Tailscale Tunnel'; Address='100.64.0.1' } }
$null = Assert-MeshRoute $node

$folder = 'C:\Program Files\RelayPilotMeshSSH'
Assert-Rejected { Get-MeshServerConfig $node "bob`nPasswordAuthentication yes" $folder } 'invalid-account-or-node'
$config = Get-MeshServerConfig $node 'bob' $folder
foreach ($line in @('ListenAddress 100.64.0.1','AllowUsers bob@100.64.0.2','PasswordAuthentication no',
    'AuthenticationMethods publickey','AddressFamily inet','AllowTcpForwarding local')) {
    Assert-Condition ($line -cin ($config -split '\r?\n')) "config: $line"
}
Assert-Condition ([regex]::Matches($config, '(?m)^ListenAddress ').Count -eq 1) 'exactly one listener'

foreach ($directory in @($true, $false)) {
    $acl = New-MeshSecurity -Directory:$directory
    Assert-Condition (Test-MeshSecurity $acl) 'administrator ownership and private ACL'
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))
    Assert-Condition (!(Test-MeshSecurity $acl)) 'reject an unexpected owner'
}
$acl = New-MeshSecurity
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'), 'Read', 'Allow'))
Assert-Condition (!(Test-MeshSecurity $acl)) 'reject an additional reader'

# Windows emits the prompt without a newline before the first command result.
$shell = Join-Path ([Environment]::GetFolderPath('System')) 'cmd.exe'
$psi = [Diagnostics.ProcessStartInfo]::new($shell, '/Q /D')
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
$session = [Diagnostics.Process]::Start($psi)
try {
    Send-MeshHeartbeat $session 'Windows'
    Send-MeshHeartbeat $session 'Windows'
} finally { Stop-MeshProbe $session }

$dir = [IO.Directory]::CreateTempSubdirectory('RelayPilot-Mesh-Test-')
$key = Join-Path $dir.FullName 'test.pub'
$a = Join-Path $dir.FullName 'a.json'
$b = Join-Path $dir.FullName 'b.json'
$original = Join-Path $dir.FullName 'sshd_config_default'
$copy = Join-Path $dir.FullName 'sshd_config'
try {
    [IO.File]::WriteAllText($original, '# test template')
    [IO.File]::Copy($original, $copy)
    $stamp = Get-MeshTemplateStamp $copy $original
    Assert-Condition ($stamp -ceq (Get-MeshTemplateStamp $copy $original)) 'unchanged default template'
    [IO.File]::SetLastWriteTimeUtc($copy, [DateTime]::UtcNow.AddHours(-1))
    Assert-Condition ($stamp -cne (Get-MeshTemplateStamp $copy $original)) 'reject changed file metadata'
    [IO.File]::WriteAllText($copy, '# next template')
    Assert-Rejected { Get-MeshTemplateStamp $copy $original } 'The system sshd_config differs from the Windows template. Preserve the existing SSH installation.'
    [IO.File]::Delete($copy)
    Assert-Rejected { Get-MeshTemplateStamp $copy $original } 'Cannot verify the original Windows OpenSSH template. Preserve the existing SSH installation.'

    $pk = 'ssh-ed25519 ' + [Convert]::ToBase64String([Convert]::FromHexString('0000000B7373682D6564323535313900000020' + ('02' * 32)))
    [IO.File]::WriteAllText($key, "$pk comment")
    $result = Read-MeshPublicKey $key
    Assert-Condition ($result.Key -ceq $pk -and $result.Fingerprint -ceq 'SHA256:baqJQcVDEweKmw1OiZxGooCG2MGxYtwsQQzzOstxmiA') 'public key fingerprint'
    foreach ($bad in @('ssh-rsa AAA', ('command="cmd" ' + $pk), ($pk + [char]10 + $pk))) {
        [IO.File]::WriteAllText($key, $bad)
        Assert-Rejected { Read-MeshPublicKey $key } 'expected-one-ed25519-public-key'
    }

    $row = @{
        side = 'A'; version = 1; selfTag = Get-MeshTag 'nodeA'; peerTag = Get-MeshTag 'nodeB'
        peer = 'passed'; peerRoute = 'passed'; tailscale = 'passed'; campusRoute = 'campus'; publicRoute = 'tun'
        publicKeyLogin = 'passed'; continuity = 'passed'; heartbeats = 3; sshd = 'mesh-only'
        samples = @(@{atUtc='2026-01-01T10:00:00Z'; changes=@()},@{atUtc='2026-01-01T10:00:30Z';changes=@('Tun')})
    }
    [IO.File]::WriteAllText($a, ($row | ConvertTo-Json -Depth 6))
    $row.side = 'B'
    $row.selfTag, $row.peerTag = $row.peerTag, $row.selfTag
    $row.samples = @(@{atUtc='2026-01-01T09:59:59Z';changes=@()},@{atUtc='2026-01-01T10:00:35Z';changes=@()})
    function Compare-Fixture([bool]$Expected) {
        [IO.File]::WriteAllText($b, ($row | ConvertTo-Json -Depth 6))
        $check = & "$PSScriptRoot\Compare-MeshPair.ps1" -ReportA $a -ReportB $b -RequireBothVpn -RequireChange Tun | ConvertFrom-Json
        Assert-Condition ($check.passed -eq $Expected) 'pair comparison'
    }
    Compare-Fixture $true
    $row.samples[0].atUtc = '2026-01-01T10:00:04Z'
    Compare-Fixture $false
    $row.samples[0].atUtc = '2026-01-01T09:59:59Z'
    $row.publicKeyLogin = 'not-tested'
    Compare-Fixture $false
    $row.publicKeyLogin = 'passed'
    $row.selfTag = $row.peerTag
    Compare-Fixture $false
} finally {
    foreach ($file in @($key,$a,$b,$original,$copy)) { [IO.File]::Delete($file) }
    $dir.Delete()
}
'Offline checks passed. No live devices tested.'
