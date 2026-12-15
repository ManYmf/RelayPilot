#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot '..\client\src-tauri\src\components\inspect.ps1'
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$name = 'relay-components-' + [Guid]::NewGuid().ToString('N')
$root = Join-Path $temp $name
$fixturePrefix = "$root\"
$paths = @{
    RELAY_TS_CLI = 'tailscale.exe'
    RELAY_ATRUST = 'Sangfor\aTrust\aTrustTray\aTrustTray.exe'
    RELAY_SSH_DIR = 'OpenSSH'
    RELAY_STANDALONE_DIR = 'Standalone Server'
    RELAY_VSCODE = 'Code.exe'
    RELAY_EXTENSION_DIR = 'extensions'
}
$original = @{}
$encoding = [Console]::OutputEncoding
function Get-CimInstance($ClassName, $Filter) {
    if ($ClassName -ne 'Win32_Service') { throw 'Unexpected class' }
    switch ($Filter) {
        "Name='sshd'" { $sshd }
        "Name='Tailscale'" { $tailscale }
        default { throw 'Unexpected service' }
    }
}
function Get-Item($LiteralPath, [switch]$Force, $ErrorAction) {
    if (![IO.Path]::GetFullPath($LiteralPath).StartsWith($fixturePrefix)) { throw 'Outside fixture' }
    if ($LiteralPath -eq $denied) { throw [UnauthorizedAccessException]::new() }
    $item = Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath -Force -ErrorAction Stop
    if ($LiteralPath -eq $uninstaller) {
        return @{FullName=$item.FullName;VersionInfo=@{ProductName='aTrust';ProductVersion='2.5.16.31';OriginalFilename='uninstall.exe'}}
    }
    if ($LiteralPath -eq $env:RELAY_ATRUST) {
        return @{FullName=$item.FullName;VersionInfo=@{ProductVersion='2.0.2.0';FileVersion='2.0.2.0'}}
    }
    if ($LiteralPath -eq $env:RELAY_TS_CLI) {
        return @{VersionInfo=@{ProductVersion='1.106.5.0';FileVersion='1.106.5.0'}}
    }
    return $item
}
function Set-Fixture($Relative, $Text='inert') {
    $path = Join-Path $root $Relative
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path, $Text)
}
function Read-Report {
    $items = (& $target | ConvertFrom-Json)
    if ($items.Count -ne 6) { throw 'Expected six component rows.' }
    $result = @{}
    foreach ($item in $items) {
        if ($item.standalone -isnot [bool] -or ($null -ne $item.running -and $item.running -isnot [bool]) -or
            ($null -ne $item.version -and $item.version -isnot [string])) { throw "Unexpected fields on $($item.id)" }
        $result[$item.id] = $item
    }
    return $result
}

[void][IO.Directory]::CreateDirectory($root)
try {
    foreach ($key in $paths.Keys) {
        $original[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, (Join-Path $root $paths[$key]))
    }
    $uninstaller = Join-Path $root 'Sangfor\aTrust\uninstall.exe'
    $report = Read-Report
    if ($report.Count -ne 6 -or ($report.Values | Where-Object state -ne 'missing')) { throw 'Invalid empty report.' }

    Set-Fixture 'Standalone Server\sshd.exe'
    Set-Fixture 'OpenSSH\ssh.exe'
    Set-Fixture 'tailscale.exe'
    $report = Read-Report
    if ($report.sshServer.state -ne 'partial' -or $report.sshServer.standalone -or
        $report.sshClient.state -ne 'partial' -or $report.tailscale.state -ne 'partial') { throw 'Incomplete install.' }

    $sshd = @{State='Running';PathName='C:\Other\sshd.exe'}
    $tailscale = @{State='Stopped'}
    $report = Read-Report
    if ($report.sshServer.state -ne 'partial' -or $report.sshServer.standalone) { throw 'Unrelated SSH service.' }
    if ($report.tailscale.state -ne 'installed' -or $report.tailscale.version -ne '1.106.5' -or
        $report.tailscale.running -ne $false) { throw 'Tailscale status.' }

    $sshd.PathName = '"' + $env:RELAY_STANDALONE_DIR + '\sshd.exe" -f "config"'
    Set-Fixture 'OpenSSH\sftp.exe'
    Set-Fixture 'OpenSSH\ssh-keygen.exe'
    Set-Fixture 'Code.exe'
    Set-Fixture 'resources\app\package.json' '{"version":"1.123.4"}'
    $denied = $env:RELAY_ATRUST
    $report = Read-Report
    if ($report.sshServer.state -ne 'installed' -or !$report.sshServer.running -or !$report.sshServer.standalone -or
        $report.sshClient.state -ne 'installed' -or $report.code.version -ne '1.123.4' -or
        $report.campus.state -ne 'unknown') { throw 'Independent installation checks.' }

    $sshd.PathName = Join-Path $env:RELAY_SSH_DIR 'sshd.exe'
    $denied = $null
    Set-Fixture 'Sangfor\aTrust\aTrustTray\aTrustTray.exe'
    $package = '{"publisher":"ms-vscode-remote","name":"remote-ssh","version":"1.2.3"}'
    Set-Fixture 'extensions\ms-vscode-remote.remote-ssh-1.2.3\package.json' $package
    $report = Read-Report
    if ($report.sshServer.state -ne 'partial' -or $report.sshServer.standalone -or $report.campus.state -ne 'installed' -or
        $report.extension.version -ne '1.2.3') { throw 'Orphaned service or legacy extension.' }
    if ($null -ne $report.campus.version) { throw 'aTrust version without an uninstaller.' }

    Set-Fixture 'Sangfor\aTrust\uninstall.exe'
    $report = Read-Report
    if ($report.campus.state -ne 'installed' -or $report.campus.version -ne '2.5.16.31') { throw 'aTrust package version.' }
    $denied = $uninstaller
    $report = Read-Report
    if ($report.campus.state -ne 'installed' -or $null -ne $report.campus.version) { throw 'Denied aTrust package version.' }
    $denied = $null

    Set-Fixture 'OpenSSH\sshd.exe'
    Set-Fixture 'extensions\.obsolete' '{"ms-vscode-remote.remote-ssh-1.2.3":true}'
    if ((Read-Report).extension.state -ne 'missing') { throw 'Obsolete extension shown as installed.' }
    Set-Fixture 'extensions\.obsolete' '{}'
    Set-Fixture 'extensions\extensions.json' '[]'
    $report = Read-Report
    if ($report.sshServer.state -ne 'installed' -or $report.sshServer.standalone -or
        $report.extension.state -ne 'missing') { throw 'Built-in service or unregistered extension.' }

    $index = '[{"identifier":{"id":"other"}},{"identifier":{"id":"ms-vscode-remote.remote-ssh"},' +
        '"version":"1.2.3","relativeLocation":"ms-vscode-remote.remote-ssh-1.2.3"}]'
    Set-Fixture 'extensions\extensions.json' $index
    if ((Read-Report).extension.version -ne '1.2.3') { throw 'The active extension was not found.' }
    Set-Fixture 'extensions\extensions.json' ($index.Replace('ms-vscode-remote.remote-ssh-1.2.3','../unrelated'))
    if ((Read-Report).extension.state -ne 'partial') { throw 'Invalid relative extension path.' }
    Set-Fixture 'extensions\extensions.json' 'broken'
    if ((Read-Report).extension.state -ne 'unknown') { throw 'Broken extension index.' }
    Write-Output 'PASS: offline component inventory.'
} finally {
    foreach ($key in $original.Keys) { [Environment]::SetEnvironmentVariable($key, $original[$key]) }
    [Console]::OutputEncoding = $encoding
    $resolved = (Resolve-Path -LiteralPath $root).ProviderPath
    if ($resolved -ne [IO.Path]::Combine($temp, $name)) { throw 'Unexpected fixture directory.' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
