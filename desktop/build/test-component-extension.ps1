#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$target = Join-Path $PSScriptRoot '..\client\src-tauri\src\components\extension.ps1'
# Import only definitions. Do not evaluate the live entry point or start a process.
$syntax = [Management.Automation.Language.Parser]::ParseFile($target, [ref]$null, [ref]$null)
foreach ($statement in $syntax.EndBlock.Statements) {
    if ($statement -is [Management.Automation.Language.FunctionDefinitionAst]) {
        . ([scriptblock]::Create($statement.Extent.Text))
    }
}

$base = [IO.Path]::GetPathRoot([Environment]::SystemDirectory) + 'Fixtures & tools\Microsoft VS Code'
$code = "$base\Code.exe"
$buildPrefix = '0123456789\'
$expectedProduct = 'Visual Studio Code'
$signer = 'CN=Microsoft Corporation, O=Microsoft Corporation, C=US'
$status = 'Valid'
$state = @{ Version = ''; Calls = 0; Writes = 0 }
function Assert-StandardUser { if ($elevated) { throw 'elevated' } }
function Assert-CodeRegistration($Root, $Version) {
    if ($unregistered -or $Root -ne $base -or $Version -ne '1.110.0') { throw 'registration' }
}
function Get-AuthenticodeSignature($LiteralPath) {
    if ($LiteralPath -ne $code) { throw 'Unexpected exe.' }
    return @{Status=$status;SignerCertificate=@{Subject=$signer}}
}
function Get-Item($LiteralPath, [switch]$Force) {
    $attributes = if ($LiteralPath -eq $link) { [IO.FileAttributes]::ReparsePoint } else { 0 }
    return @{FullName=$LiteralPath;Attributes=$attributes;VersionInfo=@{
        ProductName=$expectedProduct;CompanyName='Microsoft Corporation'
        OriginalFilename='electron.exe';ProductVersion='1.110.0'
    }}
}
function Read-CodeText($Path, $Limit) {
    if ($Path -eq "$base\Code.VisualElementsManifest.xml") {
        return 'Square150x150Logo="' + $buildPrefix + 'resources\app\resources\win32\logo.png"'
    }
    if ($Path -ne "$base\$($buildPrefix)resources\app\product.json") { throw 'Unexpected app directory.' }
    return '{"version":"1.110.0","quality":"stable","nameLong":"Visual Studio Code","commit":"0123456789012345678901234567890123456789"}'
}
function Invoke-CodeCli($Start) {
    $state.Calls++
    $prefix = '"{0}\{1}resources\app\out\cli.js" ' -f $base, $buildPrefix
    if ($Start.FileName -ne $code -or $Start.WorkingDirectory -ne $base -or $Start.UseShellExecute -or
        !$Start.CreateNoWindow -or !$Start.RedirectStandardOutput -or !$Start.RedirectStandardError -or
        $Start.EnvironmentVariables['PATH'] -ne [Environment]::SystemDirectory -or
        $Start.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] -ne '1' -or
        $Start.EnvironmentVariables['NODE_OPTIONS'] -or $Start.EnvironmentVariables['VSCODE_IPC_HOOK_CLI'] -or
        !$Start.Arguments.StartsWith($prefix)) { throw 'Unexpected CLI invocation.' }
    $options = $Start.Arguments.Substring($prefix.Length)
    if ($options -eq '--list-extensions --show-versions') {
        $lines = @('ms-vscode-remote.remote-ssh-edit@1.2.3','ms-vscode-remoteXremote-ssh@9.9.9')
        if ($state.Version) { $lines += 'ms-vscode-remote.remote-ssh@' + $state.Version }
        return ($lines -join [Environment]::NewLine) + [Environment]::NewLine
    }
    $state.Writes++
    if ($failure) { throw 'mock failure' }
    if ($unchanged) { return }
    switch -CaseSensitive ($options) {
        '--install-extension ms-vscode-remote.remote-ssh' { $state.Version = '1.0.0' }
        '--install-extension ms-vscode-remote.remote-ssh@1.1.0 --force --do-not-include-pack-dependencies' {
            $state.Version = if ($stale) { '1.0.0' } else { '1.1.0' }
        }
        '--uninstall-extension ms-vscode-remote.remote-ssh' { $state.Version = '' }
        default { throw 'Unexpected extension action.' }
    }
    return 'CLI chatter'
}

function Assert-Result($Action, $Expected, $Writes, $Target) {
    $actual = @(Invoke-RemoteSshAction $Action $code $Target | ConvertTo-Json -Compress)
    if ($actual.Count -ne 1 -or $actual[0] -cne $Expected -or $state.Writes -ne $Writes) {
        throw "Unexpected $Action result."
    }
}
function Assert-Rejected($Action, $Reason, $Path = $code, $Target) {
    try { $null = Invoke-RemoteSshAction $Action $Path $Target }
    catch {
        if ($_.Exception.Message -ne $Reason) { throw }
        return
    }
    throw "Expected rejection for $Reason."
}
$elevated = $true
Assert-Rejected 'install' 'elevated'
$elevated = $false
Assert-Rejected 'update --force' 'Unknown extension action.'
Assert-Rejected 'install' 'Invalid Code.exe path.' "$base\Other.exe"
Assert-Rejected 'install' 'Invalid Code.exe path.' "$base\..\Code.exe"
Assert-Rejected 'install' 'Invalid Code.exe path.' '\\server\share\Code.exe'
$unregistered = $true
Assert-Rejected 'install' 'registration'
$unregistered = $false
$expectedProduct = 'Visual Studio'
Assert-Rejected 'install' 'Untrusted VS Code executable.'
$expectedProduct = 'Visual Studio Code'
$status = 'HashMismatch'
Assert-Rejected 'install' 'Untrusted VS Code executable.'
$status = 'Valid'
$signer = 'CN=Microsoft Corporation, O=Microsoft Corporation Example, C=US'
Assert-Rejected 'install' 'Untrusted VS Code executable.'
$signer = 'CN=Microsoft Corporation, O=Microsoft Corporation, C=US'
$buildPrefix = '..\'
Assert-Rejected 'install' 'Unknown VS Code layout.'
$buildPrefix = 'aaaaaaaaaa\'
Assert-Rejected 'install' 'VS Code product mismatch.'
$buildPrefix = '0123456789\'
$out = "$base\0123456789\resources\app\out"
foreach ($link in $base, "$base\0123456789", "$out\cli.js", "$out\vs\code\node") {
    Assert-Rejected 'install' 'Unexpected VS Code link.'
}
$link = $null
if ($state.Calls -ne 0) { throw 'Rejected input reached the CLI.' }

Assert-Rejected 'update' 'Remote SSH is missing.'
$state.Version = '1.0.0'
foreach ($badTarget in '', '1.1', '1.1.0.0', '1.1.0-beta', 'a.1.0', ' 1.1.0', '1.1.0 ', '1.1.0 --force', '1.1234567890.0') {
    Assert-Rejected 'update' 'Invalid Remote SSH target.' $code $badTarget
    if ($state.Writes) { throw 'Invalid target reached the extension installer.' }
}
$state.Version = ''
$failure = $true
Assert-Rejected 'install' 'mock failure'
$failure = $false
$unchanged = $true
Assert-Rejected 'install' 'Remote SSH verification failed.'
$unchanged = $false
$state.Writes = 0
Assert-Result 'install' '"completed"' 1
Assert-Result 'install' '"upToDate"' 1
Assert-Result 'update' '"completed"' 2 '1.1.0'
Assert-Result 'update' '"upToDate"' 2 '1.1.0'
$state.Version = '1.2.0'
Assert-Result 'update' '"upToDate"' 2 '1.1.0'
$state.Version = '1.0.0'
$stale = $true
Assert-Rejected 'update' 'Remote SSH target version mismatch.' $code '1.1.0'
$stale = $false
$buildPrefix = ''
$unchanged = $true
Assert-Rejected 'uninstall' 'Remote SSH verification failed.'
$unchanged = $false
Assert-Result 'uninstall' '"completed"' 5
Assert-Result 'uninstall' '"upToDate"' 5
$state.Version = 'unknown'
Assert-Rejected 'install' 'Unknown Remote SSH version.'
'Remote SSH offline checks passed.'
