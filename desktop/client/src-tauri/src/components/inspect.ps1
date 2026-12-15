$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Get-LocalItem([string]$Path) {
    if (!$Path) { return }
    if ($Path -notmatch '^[a-z]:[\\/]') { throw 'Expected a local path.' }
    try { $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] { return }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link.' }
    return $item
}

function Read-ComponentJson($File) {
    if ($File.PSIsContainer -or $File.Length -gt 2MB) { throw 'Invalid manifest.' }
    return ([IO.File]::ReadAllText($File.FullName) | ConvertFrom-Json)
}

function Get-ProductVersion($File, [bool]$ThreeParts) {
    $info = $File.VersionInfo
    foreach ($text in $info.ProductVersion,$info.FileVersion) {
        if ($text -match '(?<!\d)(\d+\.\d+\.\d+)(\.\d+)?') {
            if ($ThreeParts) { return $Matches[1] }
            return $Matches[0]
        }
    }
}

function Get-CampusPackageVersion([string]$Tray) {
    # The tray is versioned independently. Read the installed suite's metadata without executing it.
    if ($Tray -notmatch '^[a-z]:\\.+\\Sangfor\\aTrust\\aTrustTray\\aTrustTray\.exe$') { return }
    try {
        $root = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($Tray))
        foreach ($dir in $root,[IO.Path]::GetDirectoryName($root)) {
            if (!(Get-LocalItem $dir).PSIsContainer) { return }
        }
        $package = Get-LocalItem (Join-Path $root 'uninstall.exe')
        if (!$package -or $package.PSIsContainer) { return }
        $info = $package.VersionInfo
        if ($info.ProductName -eq 'aTrust' -and $info.OriginalFilename -eq 'uninstall.exe' -and
            $info.ProductVersion -match '^[0-9]+(?:\.[0-9]+){2,3}$') { return $info.ProductVersion }
    } catch { return }
}

function Get-RemoteExtension($Row) {
    $base = Get-LocalItem $env:RELAY_EXTENSION_DIR
    if (!$base) { return }
    $id = 'ms-vscode-remote.remote-ssh'
    $index = Get-LocalItem (Join-Path $base.FullName 'extensions.json')
    if ($index) {
        $active = Read-ComponentJson $index | Where-Object { $_.identifier.id -eq $id } | Select-Object -First 1
        if (!$active) { return }
        $Row.state = 'partial'
        $name = $active.relativeLocation
        if (!$name) { $name = "$id-$($active.version)" }
        if ($name -isnot [string] -or $name.Length -gt 128) { return }
        $names = @($name)
    } else {
        # Older installations may have only extension folders, including obsolete versions.
        $obsolete = Get-LocalItem (Join-Path $base.FullName '.obsolete')
        if ($obsolete) { $obsolete = Read-ComponentJson $obsolete }
        $names = Get-ChildItem -LiteralPath $base.FullName -Directory -Filter "$id-*" |
            Where-Object { !$obsolete.($_.Name) } | Select-Object -First 16 -ExpandProperty Name
    }
    foreach ($name in $names) {
        if ($name -notmatch '^ms-vscode-remote\.remote-ssh-\d+\.\d+\.\d+(-[a-z0-9.-]+)?$') { continue }
        $folder = Get-LocalItem (Join-Path $base.FullName $name)
        if (!$folder) { continue }
        $file = Get-LocalItem (Join-Path $folder.FullName 'package.json')
        if (!$file) { continue }
        $package = Read-ComponentJson $file
        if ($package.publisher -ne 'ms-vscode-remote' -or $package.name -ne 'remote-ssh' -or $package.version -isnot [string] -or
            $package.version -notmatch '^\d+\.\d+\.\d+$' -or ($active -and $package.version -ne $active.version)) { continue }
        if (!$Row.version -or [version]$package.version -gt [version]$Row.version) {
            $Row.version = $package.version
            $Row.state = 'installed'
        }
    }
}

function Get-ServerComponent($Row) {
    if (!$env:RELAY_SSH_DIR -or !$env:RELAY_STANDALONE_DIR) { throw 'Missing SSH paths.' }
    $stock = Join-Path $env:RELAY_SSH_DIR 'sshd.exe'
    $standalone = Join-Path $env:RELAY_STANDALONE_DIR 'sshd.exe'
    $service = Get-CimInstance Win32_Service -Filter "Name='sshd'"
    if (!$service) {
        if ((Get-LocalItem $stock) -or (Get-LocalItem $standalone)) { $Row.state = 'partial' }
        return
    }
    $Row.state = 'partial'
    $path = [Environment]::ExpandEnvironmentVariables($service.PathName).Trim()
    if ($path -match '^"([^"]+)"(\s|$)') { $path = $Matches[1] }
    if ($path -notin $stock,$standalone) { return }
    $Row.standalone = $path -eq $standalone
    $file = Get-LocalItem $path
    if (!$file -or $file.PSIsContainer) { return }
    $Row.state = 'installed'
    $Row.version = Get-ProductVersion $file $false
    $Row.running = $service.State -eq 'Running'
}

function Get-ComponentRow($Id) {
    $row = [ordered]@{id=$Id;state='missing';version=$null;running=$null;standalone=$false}
    try {
        switch ($Id) {
            'sshServer' { Get-ServerComponent $row }
            'extension' { Get-RemoteExtension $row }
            'sshClient' {
                if (!$env:RELAY_SSH_DIR) { throw 'Missing SSH path.' }
                $files = @(foreach ($name in 'ssh.exe','sftp.exe','ssh-keygen.exe') {
                    $file = Get-LocalItem (Join-Path $env:RELAY_SSH_DIR $name)
                    if ($file -and !$file.PSIsContainer) { $file }
                })
                if ($files.Count) {
                    $row.state = if ($files.Count -eq 3) { 'installed' } else { 'partial' }
                    $row.version = Get-ProductVersion $files[0] $false
                }
            }
            default {
                $path = @{tailscale=$env:RELAY_TS_CLI;campus=$env:RELAY_ATRUST;code=$env:RELAY_VSCODE}[$Id]
                $file = Get-LocalItem $path
                if ($file -and !$file.PSIsContainer) {
                    $row.state = 'installed'
                    if ($Id -eq 'campus') { $row.version = Get-CampusPackageVersion $path }
                    else { $row.version = Get-ProductVersion $file ($Id -eq 'tailscale') }
                    if ($Id -eq 'code') {
                        $manifest = Get-LocalItem (Join-Path $file.DirectoryName 'resources\app\package.json')
                        if ($manifest) {
                            $version = (Read-ComponentJson $manifest).version
                            if ($version -is [string] -and $version -match '^\d+\.\d+\.\d+$') { $row.version = $version }
                        }
                    }
                }
                if ($Id -eq 'tailscale') {
                    $service = Get-CimInstance Win32_Service -Filter "Name='Tailscale'"
                    if ($service) { $row.running = $service.State -eq 'Running' }
                    if (($row.state -eq 'installed') -xor [bool]$service) { $row.state = 'partial' }
                }
            }
        }
    } catch {
        $row.state = 'unknown'
    }
    return $row
}

$rows = foreach ($id in 'tailscale','campus','sshClient','sshServer','code','extension') {
    Get-ComponentRow $id
}
ConvertTo-Json -InputObject $rows -Compress
