$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Assert-StandardUser {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Remote SSH management requires a non-elevated user.'
    }
}

function Assert-CodeRegistration([string]$Root, [string]$Version) {
    # Stable Windows x64 and ARM64 setup IDs, including per-user installs.
    $ids = @{
        HKEY_CURRENT_USER = '771FD6B0-FA20-440A-A002-3B3BAC16DC50','D9E514E7-1A56-452D-9337-2990C0DC4310'
        HKEY_LOCAL_MACHINE = 'EA457B21-F73E-494C-ACAB-524FDE069978','A5270FC5-65AD-483E-AC30-2C276B63D0AC'
    }
    foreach ($hive in $ids.Keys) {
        foreach ($id in $ids[$hive]) {
            $key = "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\{$id}_is1"
            if ([Microsoft.Win32.Registry]::GetValue($key, 'Publisher', '') -eq 'Microsoft Corporation' -and
                [Microsoft.Win32.Registry]::GetValue($key, 'DisplayVersion', '') -eq $Version -and
                [Microsoft.Win32.Registry]::GetValue($key, 'InstallLocation', '') -in $Root,"$Root\") { return }
        }
    }
    throw 'VS Code setup registration mismatch.'
}

function Get-CodeFile([string]$Path) {
    # Walk from the volume down, before opening any files inside the installation.
    $part = $Path.Substring(0,3)
    foreach ($name in $Path.Substring(3).Split('\')) {
        $part = [IO.Path]::Combine($part, $name)
        $item = Get-Item -LiteralPath $part -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected VS Code link.' }
    }
    if ($item.PSIsContainer) { throw 'Expected a VS Code file.' }
    return $item
}

function Read-CodeText([string]$Path, [int]$Limit) {
    $file = Get-CodeFile $Path
    if ($file.Length -gt $Limit) { throw 'Invalid VS Code metadata size.' }
    return [IO.File]::ReadAllText($file.FullName)
}

function Get-CodeCli([string]$Exe) {
    if ($Exe -notmatch '^[a-z]:\\[^:*?"<>|\x00-\x1f]+\\Code\.exe\z' -or
        $Exe -match '[. ]\\' -or [IO.Path]::GetFullPath($Exe) -ne $Exe -or
        [IO.DriveInfo]::new($Exe).DriveType -ne 'Fixed') { throw 'Invalid Code.exe path.' }
    $root = [IO.Path]::GetDirectoryName($Exe)
    $info = (Get-CodeFile $Exe).VersionInfo
    $signature = Get-AuthenticodeSignature -LiteralPath $Exe
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Subject -notmatch '(?:^|,\s*)O=Microsoft Corporation(?:,|$)' -or
        $info.ProductName -ne 'Visual Studio Code' -or $info.CompanyName -ne 'Microsoft Corporation' -or
        $info.OriginalFilename -notin 'Code.exe','electron.exe' -or
        $info.ProductVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Untrusted VS Code executable.' }
    Assert-CodeRegistration $root $info.ProductVersion

    # The Windows setup manifest points to the active build. Accept only the
    # legacy flat layout or a commit prefix, never an arbitrary relative path.
    $manifest = Read-CodeText "$root\Code.VisualElementsManifest.xml" 64KB
    if ($manifest -notmatch
        'Square150x150Logo\s*=\s*"(?:(?<build>[a-f0-9]{10})\\)?resources\\app\\') {
        throw 'Unknown VS Code layout.'
    }
    $build = $Matches.build
    $app = if ($build) { "$root\$build\resources\app" } else { "$root\resources\app" }
    $product = Read-CodeText "$app\product.json" 2MB | ConvertFrom-Json
    if ($product.quality -ne 'stable' -or $product.nameLong -ne 'Visual Studio Code' -or
        $product.version -ne $info.ProductVersion -or $product.commit -notmatch '^[a-f0-9]{40}$' -or
        ($build -and !$product.commit.StartsWith($build))) { throw 'VS Code product mismatch.' }
    # cli.js imports this module for all extension operations.
    $null = Get-CodeFile "$app\out\vs\code\node\cliProcessMain.js"
    return (Get-CodeFile "$app\out\cli.js").FullName
}

function New-CodeStartInfo([string]$Exe, [string]$Cli, [string]$Operation, [string]$Target) {
    $options = switch -CaseSensitive ($Operation) {
        'list'      { '--list-extensions --show-versions' }
        'install'   { '--install-extension ms-vscode-remote.remote-ssh' }
        'update'    {
            if ($Target -cnotmatch '\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z') { throw 'Invalid Remote SSH target.' }
            "--install-extension ms-vscode-remote.remote-ssh@$Target --force --do-not-include-pack-dependencies"
        }
        'uninstall' { '--uninstall-extension ms-vscode-remote.remote-ssh' }
        default     { throw 'Unknown extension operation.' }
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Exe
    $start.WorkingDirectory = [IO.Path]::GetDirectoryName($Exe)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.Arguments = '"{0}" {1}' -f $Cli, $options
    foreach ($key in @($start.EnvironmentVariables.Keys)) {
        if ($key -match '^(NODE_|ELECTRON_|VSCODE_|RELAY_)') { $start.EnvironmentVariables.Remove($key) }
    }
    $start.EnvironmentVariables['PATH'] = [Environment]::SystemDirectory
    $start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    return $start
}

function Invoke-CodeCli($Start) {
    $process = [Diagnostics.Process]::Start($Start)
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $errors = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(120000)) {
            $process.Kill()
            throw 'VS Code CLI timed out.'
        }
        if ($process.ExitCode -ne 0 -or !$output.Wait(3000) -or !$errors.Wait(3000)) {
            throw 'VS Code CLI failed.'
        }
        return $output.Result
    } finally { $process.Dispose() }
}

function Get-RemoteSshVersion($List) {
    $text = Invoke-CodeCli $List
    if ($text -match '(?im)^ms-vscode-remote\.remote-ssh@(\d+\.\d+\.\d+)\r?$') { return $Matches[1] }
    if ($text -match '(?im)^ms-vscode-remote\.remote-ssh(@|\s|$)') { throw 'Unknown Remote SSH version.' }
}

function Invoke-RemoteSshAction([string]$Action, [string]$Exe, [string]$Target) {
    Assert-StandardUser
    if ($Action -cnotin 'install','update','uninstall') { throw 'Unknown extension action.' }
    $cli = Get-CodeCli $Exe
    $list = New-CodeStartInfo $Exe $cli 'list'
    $before = Get-RemoteSshVersion $list
    if (($Action -eq 'install' -and $before) -or ($Action -eq 'uninstall' -and !$before)) { return 'upToDate' }
    if ($Action -eq 'update' -and !$before) { throw 'Remote SSH is missing.' }
    $change = New-CodeStartInfo $Exe $cli $Action $Target
    # The extension may have auto-updated after the inventory snapshot.
    if ($Action -eq 'update' -and [version]$before -ge [version]$Target) { return 'upToDate' }
    $null = Invoke-CodeCli $change
    $after = Get-RemoteSshVersion $list
    if (($Action -eq 'uninstall' -and $after) -or ($Action -ne 'uninstall' -and !$after)) {
        throw 'Remote SSH verification failed.'
    }
    if ($Action -eq 'update' -and $after -cne $Target) { throw 'Remote SSH target version mismatch.' }
    return 'completed'
}

Invoke-RemoteSshAction $env:RELAY_COMPONENT_ACTION $env:RELAY_VSCODE $env:RELAY_EXTENSION_TARGET | ConvertTo-Json -Compress
