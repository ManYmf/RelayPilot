$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Test-WindowsProduct($Update) {
    # A managed update service can also publish third-party software.
    foreach ($category in $Update.Categories) {
        $windows = $false
        for ($node = $category; $node; $node = $node.Parent) {
            if ($node.Type -in 'Product','ProductFamily' -and $node.Name -match '^Microsoft Windows\b|^Windows\b') {
                $windows = $true
            }
            if ($node.Type -eq 'Company') {
                if ($windows -and $node.Name -match '^Microsoft(?: Corporation)?$') { return $true }
                break
            }
        }
    }
    return $false
}

function Get-OpenSshUpdateStatus($Searcher) {
    $Searcher.Online = $true
    $Searcher.CanAutomaticallyUpgradeService = $false
    $result = $Searcher.Search("IsInstalled=0 AND IsHidden=0 AND Type='Software'")
    # A partial result cannot confirm the absence of a separate update.
    if ($result.ResultCode -ne 2 -or $null -eq $result.Updates) { throw 'Windows Update search incomplete.' }
    $status = [ordered]@{sshClient='notListed';sshServer='notListed'}
    foreach ($update in $result.Updates) {
        $title = $update.Title
        if ($title -notmatch '(?<![a-z0-9])OpenSSH(?![a-z0-9])' -or $update.IsBeta -or
            $title -match 'Cumulative Update|\u7d2f\u79ef\u66f4\u65b0|\u7d2f\u7a4d\u66f4\u65b0' -or
            !(Test-WindowsProduct $update)) { continue }
        # Windows Server names the OS. Only a role attached to OpenSSH is component-specific.
        $client = $title -match 'OpenSSH[\s._-]*(?:Client\b|\u5ba2\u6237\u7aef|\u7528\u6236\u7aef)'
        $server = $title -match 'OpenSSH[\s._-]*(?:Server\b|\u670d\u52a1|\u4f3a\u670d)'
        if ($client -or !$server) { $status.sshClient = 'available' }
        if ($server -or !$client) { $status.sshServer = 'available' }
    }
    return $status
}

try {
    $session = New-Object -ComObject Microsoft.Update.Session
    $session.ClientApplicationID = 'RelayPilot'
    $status = Get-OpenSshUpdateStatus ($session.CreateUpdateSearcher())
    ConvertTo-Json -InputObject $status -Compress
} catch {
    '{"sshClient":"unavailable","sshServer":"unavailable"}'
}
