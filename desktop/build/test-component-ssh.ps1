#Requires -Version 5.1
# Parse only the three functions, never the elevated entry point. Redirect DISM to in-memory stubs.
$ErrorActionPreference = 'Stop'
$file = Join-Path $PSScriptRoot '..\client\src-tauri\src\components\openssh.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$errors)
if ($errors) { throw $errors[0].Message }
foreach ($statement in $ast.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $statement.Name -in 'Invoke-OpenSshComponent','Assert-OpenSshIdle','Get-OpenSshCapabilityState') {
        $source = $statement.Extent.Text.Replace('Add-WindowsCapability','Add-FixtureCapability').
            Replace('Remove-WindowsCapability','Remove-FixtureCapability').Replace('Get-WindowsCapability','Get-FixtureCapability')
        . ([scriptblock]::Create($source))
    }
}

$clientName = 'OpenSSH.Client~~~~0.0.1.0'
$serverName = 'OpenSSH.Server~~~~0.0.1.0'
$meshRoot = 'fixture'
$stock = 'C:\Windows\System32\OpenSSH\sshd.exe'
$db = @{ states=@{$clientName='NotPresent';$serverName='NotPresent'}; calls=@(); reads=0; restart=$false }
function Get-FixtureCapability([switch]$Online,$Name,$ErrorAction) {
    if (!$Online -or !$db.states.ContainsKey($Name)) { throw 'Wrong capability.' }
    $db.reads++
    return @{Name=$Name;State=$db.states[$Name]}
}
function Add-FixtureCapability([switch]$Online,$Name,$ErrorAction) {
    if (!$Online -or !$db.states.ContainsKey($Name)) { throw 'Wrong install.' }
    $db.calls += "add:$Name"
    if (!$db.unchanged) { $db.states[$Name]='Installed' }
    return @{RestartNeeded=$db.restart}
}
function Remove-FixtureCapability([switch]$Online,$Name,$ErrorAction) {
    if (!$Online -or !$db.states.ContainsKey($Name)) { throw 'Wrong removal.' }
    $db.calls += "remove:$Name"
    if ($db.fail) { throw 'DISM mock failure' }
    $db.states[$Name]='NotPresent'
    return @{RestartNeeded=$db.restart}
}
function Get-CimInstance($ClassName,$Filter,$Property,$ErrorAction) {
    if ($ClassName -eq 'Win32_Service' -and $Filter -eq "Name='sshd'") { return $db.service }
    if ($ClassName -eq 'Win32_Process' -and $Filter.Contains("Name='ssh.exe'") -and $Filter.Contains("Name='sftp.exe'")) {
        return $db.process
    }
    throw 'Unexpected system query.'
}
function Get-ItemProperty($LiteralPath,$ErrorAction) {
    if ($db.noKey) { throw [Management.Automation.ItemNotFoundException]::new() }
    return @{MeshSSH=$db.marker}
}
function Test-Path($LiteralPath) { return $db.record -and $LiteralPath.EndsWith($db.record) }
function Assert-Result($Id,$Action,$Expected) {
    $reply = @(Invoke-OpenSshComponent ([pscustomobject]@{id=$Id;action=$Action}))
    if ($reply.Count -ne 1 -or $reply[0] -cne ('"' + $Expected + '"')) { throw "Unexpected $Id $Action result." }
}
function Assert-Rejected($Request,$Pattern) {
    $before = $db.calls.Count
    try { $null = Invoke-OpenSshComponent $Request }
    catch {
        if ($_.Exception.Message -notmatch $Pattern -or $db.calls.Count -ne $before) { throw }
        return
    }
    throw "Expected rejection matching $Pattern."
}

Assert-Rejected @{id='sshClient';action='INSTALL'} 'Invalid'
Assert-Rejected @{id='other';action='uninstall'} 'Invalid'
Assert-Rejected @{id='sshClient';action='install';name='other'} 'Invalid'
Assert-Rejected @{id=@('sshServer');action='install'} 'Invalid'
Assert-Result sshClient install completed
Assert-Result sshClient install completed
if ($db.reads -ne 3 -or ($db.calls -join ',') -ne "add:$clientName") { throw 'Expected one verified install.' }

$remove = @{id='sshClient';action='uninstall'}
foreach ($dbMarker in 'installed','prepared') {
    $db.marker=$dbMarker
    Assert-Rejected $remove 'pairing'
}
$db.marker=$null
foreach ($fileName in 'state.json','prepared.json') {
    $db.record=$fileName
    Assert-Rejected $remove 'pairing'
}
$db.record=$null
$db.process=@{Name='sftp.exe'}
Assert-Rejected $remove 'active'
$db.process=$null
$db.service=@{PathName='"C:\Program Files\Standalone\sshd.exe"';State='Stopped';StartName='LocalSystem';StartMode='Manual'}
Assert-Rejected $remove 'unmodified'
Assert-Rejected @{id='sshServer';action='install'} 'existing'
$db.service.PathName=$stock
$db.service.State='Running'
Assert-Rejected $remove 'unmodified'
$db.service=$null

$db.noKey=$true
$db.fail=$true
try { $null = Invoke-OpenSshComponent $remove; throw 'Expected removal failure.' }
catch { if ($_.Exception.Message -ne 'DISM mock failure') { throw } }
$db.fail=$false
Assert-Result sshClient uninstall completed
Assert-Result sshClient uninstall completed
if ($db.calls.Count -ne 3 -or $db.calls[-1] -ne "remove:$clientName") { throw 'Repeated removal.' }
$db.restart=$true
Assert-Result sshServer install restartRequired
$db.restart=$false
if ($db.calls[-1] -ne "add:$serverName") { throw 'Incorrect server capability.' }
Assert-Rejected @{id='sshServer';action='uninstall'} 'disagree'
$db.service=@{PathName=('"'+$stock+'"');State='Stopped';StartName='LocalSystem';StartMode='Manual'}
Assert-Result sshServer uninstall completed
if ($db.calls[-1] -ne "remove:$serverName") { throw 'Incorrect removal.' }

$db.states[$clientName]='InstallPending'
Assert-Result sshClient install restartRequired
$db.states[$clientName]='Unknown'
Assert-Rejected $remove 'determine'
$db.states[$clientName]='NotPresent'
$db.unchanged=$true
try { Assert-Result sshClient install completed; throw 'Missing postcondition check.' }
catch { if ($_.Exception.Message -notmatch 'did not finish') { throw } }
Write-Output 'PASS: OpenSSH component servicing with mock Windows capabilities.'
