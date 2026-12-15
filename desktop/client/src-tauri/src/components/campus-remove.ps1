# Read only machine registrations. Never run an uninstall command from the registry.
function Get-CampusUninstaller([string]$Tray) {
    if ($Tray -notmatch '^[a-z]:\\.+\\Sangfor\\aTrust\\aTrustTray\\aTrustTray\.exe$') { return }
    $root = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Tray))
    foreach ($dir in $root,[IO.Path]::GetDirectoryName($root)) {
        if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
    }
    foreach ($base in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall') {
        try { $keys = Get-ChildItem -LiteralPath $base -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] { continue }
        foreach ($key in $keys) {
            if ($key.GetValue('DisplayName') -notmatch '^aTrust(\s|$)' -or
                $key.GetValue('Publisher') -notmatch '^(Sangfor|\u6df1\u4fe1\u670d)') { continue }
            $registered = [string]$key.GetValue('UninstallString')
            foreach ($name in 'uninst.exe','uninstall.exe','unins000.exe','aTrustUninstall.exe') {
                $candidate = [IO.Path]::Combine($root,$name)
                if ($registered -notin $candidate,('"' + $candidate + '"')) { continue }
                $file = Get-Item -LiteralPath $candidate -Force
                if ($file.PSIsContainer -or $file.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
                $sig = Get-AuthenticodeSignature -LiteralPath $candidate
                if ($sig.Status -eq 'Valid' -and
                    $sig.SignerCertificate.Subject -cmatch '(?:^|, )O=Sangfor Technologies Inc\.(?:,|$)') {
                    return $candidate
                }
            }
        }
    }
}

if ($env:RELAY_COMPONENT_ID -cne 'campus' -or $env:RELAY_COMPONENT_ACTION -cne 'uninstall') {
    throw 'Unexpected aTrust action.'
}
try { $file = Get-CampusUninstaller $env:RELAY_ATRUST } catch { $file = $null }
if (!$file) { return '"openedSettings"' }
$process = Start-Process -FilePath $file -WorkingDirectory ([IO.Path]::GetDirectoryName($file)) -Wait -PassThru -ErrorAction Stop
switch ($process.ExitCode) {
    0 { return '"completed"' }
    1602 { return '"cancelled"' }
    3010 { return '"restartRequired"' }
    1641 { return '"restartRequired"' }
    default { throw 'aTrust removal did not complete.' }
}
