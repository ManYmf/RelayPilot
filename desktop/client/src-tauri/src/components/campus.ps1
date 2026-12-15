# Both the portal download and the local file picker feed the same locked verification path.
function ConvertTo-CampusVersion([string]$Value) {
    if ($Value -notmatch '^\s*v?([0-9]+(?:\.[0-9]+){2,3})\s*$') { return }
    [version]$number = $null
    if (![version]::TryParse($Matches[1], [ref]$number)) { return }
    if ($number.Revision -lt 0) { return [version]::new($number.Major,$number.Minor,$number.Build,0) }
    return $number
}

function Assert-CampusInstaller([string]$File) {
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Sangfor Technologies Inc\.(?:,|$)') {
        throw 'Unexpected aTrust installer publisher.'
    }
    $version = (Get-Item -LiteralPath $File).VersionInfo
    if (($version.ProductName -notmatch 'aTrust' -and $version.FileDescription -notmatch 'aTrust' -and
        $version.OriginalFilename -notmatch 'aTrust') -or $version.OriginalFilename -match 'Tray|Uninstall|Unins\d*\.exe') {
        throw 'Expected an aTrust product installer.'
    }
    $product = ConvertTo-CampusVersion $version.ProductVersion
    if ($product) { return $product }
    return ConvertTo-CampusVersion $version.FileVersion
}

function Invoke-CampusInstaller([string]$Path, [switch]$Portal, [switch]$Update, [string]$Current, [string]$Expected) {
    if ($Path -notmatch '^[a-z]:\\.+\.exe$') { throw 'Select a local executable.' }
    $source = Get-Item -LiteralPath $Path -Force
    if ($source.PSIsContainer -or $source.Attributes -band [IO.FileAttributes]::ReparsePoint -or
        $source.Length -le 0 -or $source.Length -gt 1GB) { throw 'Invalid installer file.' }
    # Stage only this file in an empty per-user directory, away from any sibling DLLs.
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    if ($local -notmatch '^[a-z]:\\') { throw 'Local staging directory unavailable.' }
    $dir = Join-Path $local ('RelayPilot-aTrust-' + [Guid]::NewGuid().ToString('N'))
    # The aTrust bootstrapper reads its school and gateway from the filename.
    $name = if ($Portal) {
        (-join [char[]](0x5357,0x4EAC,0x5927,0x5B66)) + '[https@vpn.nju.edu.cn@443].exe'
    } else { 'aTrustSetup.exe' }
    $exe = Join-Path $dir $name
    $null = New-Item -Path $dir -ItemType Directory -ErrorAction Stop
    try {
        [IO.File]::Copy($source.FullName, $exe, $false)
        $lock = [IO.File]::Open($exe,'Open','Read','Read')
        try {
            $candidate = Assert-CampusInstaller $exe
            $installed = ConvertTo-CampusVersion $Current
            if ($Portal -and $Update) {
                $target = ConvertTo-CampusVersion $Expected
                if (!$target -or !$candidate -or !$installed) { throw 'RELAY_CAMPUS_VERSION_UNKNOWN' }
                if ($candidate -ne $target) { throw 'RELAY_CAMPUS_VERSION_MISMATCH' }
            }
            if ($candidate -and $installed -and $candidate -le $installed) { return '"upToDate"' }
            $process = Start-Process -FilePath $exe -WorkingDirectory $dir -Wait -PassThru -ErrorAction Stop
            switch ($process.ExitCode) {
                0 { return '"completed"' }
                1602 { return '"cancelled"' }
                3010 { return '"restartRequired"' }
                1641 { return '"restartRequired"' }
                default { throw 'aTrust setup did not complete.' }
            }
        } finally { $lock.Dispose() }
    } finally {
        # Do not recursively delete anything a vendor installer may have created.
        try { [IO.File]::Delete($exe); [IO.Directory]::Delete($dir,$false) } catch {}
    }
}

if ($env:RELAY_COMPONENT_ID -cne 'campus' -or $env:RELAY_COMPONENT_ACTION -cnotin 'install','update' -or
    $env:RELAY_CAMPUS_SOURCE -cnotin 'local','portal') {
    throw 'Unexpected aTrust action.'
}
Invoke-CampusInstaller $env:RELAY_CAMPUS_INSTALLER -Current $env:RELAY_CAMPUS_CURRENT `
    -Expected $env:RELAY_CAMPUS_EXPECTED `
    -Portal:($env:RELAY_CAMPUS_SOURCE -ceq 'portal') -Update:($env:RELAY_COMPONENT_ACTION -ceq 'update')
