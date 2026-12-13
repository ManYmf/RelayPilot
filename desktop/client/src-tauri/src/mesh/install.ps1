# Embedded by RelayPilot. Run only in the dedicated 64-bit Windows PowerShell helper.
# Upgrade the fixed package, byte count and SHA-256 together from pkgs.tailscale.com/stable/.
$ErrorActionPreference = 'Stop'

function Receive-MeshPackage($Response, [IO.Stream]$Destination, [long]$Expected, $Clock) {
    if ([int]$Response.StatusCode -ne 200 -or
        ($Response.ContentLength -ne -1 -and $Response.ContentLength -ne $Expected)) {
        throw 'Unexpected response from the Tailscale package server.'
    }
    $source = $Response.GetResponseStream()
    try {
        $buffer = New-Object byte[] 131072
        $size = 0L
        while (($read = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $size += $read
            if ($size -gt $Expected -or $Clock.Elapsed.TotalSeconds -gt 300) {
                throw 'Tailscale download exceeded the allowed size or time.'
            }
            $Destination.Write($buffer, 0, $read)
        }
        if ($size -ne $Expected) { throw 'Incomplete Tailscale download.' }
    } finally {
        $source.Dispose()
    }
}

function Save-MeshPackage([string]$Path) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $request = [Net.HttpWebRequest]::Create('https://pkgs.tailscale.com/stable/tailscale-setup-1.106.5-amd64.msi')
    $request.AllowAutoRedirect = $false
    $request.Timeout = 30000
    $request.ReadWriteTimeout = 30000
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $response = $request.GetResponse()
    try {
        $file = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
        try { Receive-MeshPackage $response $file 171614208 $clock }
        finally { $file.Dispose() }
    } finally {
        $response.Dispose()
    }
}

function Assert-MeshPackage([string]$Path) {
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne 'D1AC89D55BBC069F17EDC3B8F6CB5F22C279B91B39BEC9B6C3BDA0DE9E9AEB9D') {
        throw 'Tailscale MSI integrity check failed.'
    }
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Tailscale Inc\.(?:,|$)') {
        throw 'Tailscale MSI publisher verification failed.'
    }
}

function Install-MeshPackage([string]$Path) {
    $installer = Join-Path ([Environment]::GetFolderPath('System')) 'msiexec.exe'
    # TS_NOLAUNCH affects only this install. Enrollment is initiated by the signed-in user.
    $arguments = '/i "' + $Path + '" /qn /norestart TS_NOLAUNCH=1'
    $process = Start-Process -FilePath $installer -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -in 3010,1641) { throw 'Restart Windows to finish installing Tailscale.' }
    if ($process.ExitCode -ne 0) { throw "Windows Installer could not install Tailscale (code $($process.ExitCode))." }
}

function Test-MeshInstallReady([string]$Cli) {
    $service = Get-Service -Name Tailscale -ErrorAction SilentlyContinue
    return ($null -ne $service -and $service.Status -eq 'Running' -and [IO.File]::Exists($Cli))
}

function Invoke-MeshInstall {
    $programs = [Environment]::GetFolderPath('ProgramFiles')
    $cli = Join-Path $programs 'Tailscale\tailscale.exe'
    if (Test-MeshInstallReady $cli) { return }
    if ([IO.File]::Exists($cli) -or (Get-Service -Name Tailscale -ErrorAction SilentlyContinue)) {
        throw 'An existing Tailscale installation was detected. Check its service or repair it in Windows.'
    }
    # Stage only in the machine-owned Program Files tree, never in the caller's TEMP.
    $folder = Join-Path $programs ('RelayPilot-Tailscale-' + [Guid]::NewGuid().ToString('N'))
    $package = Join-Path $folder 'tailscale.msi'
    $null = New-Item -ItemType Directory -Path $folder -ErrorAction Stop
    try {
        Save-MeshPackage $package
        Assert-MeshPackage $package
        Install-MeshPackage $package
    } finally {
        [IO.File]::Delete($package)
        [IO.Directory]::Delete($folder, $false)
    }
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        if (Test-MeshInstallReady $cli) { return }
        Start-Sleep -Milliseconds 500
    }
    throw 'Tailscale was installed but its service is not ready. Check the Tailscale service in Windows.'
}

if (![Environment]::Is64BitProcess -or
    !([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Tailscale installation requires Windows administrator approval.'
}
Invoke-MeshInstall
Write-Output '{}'
