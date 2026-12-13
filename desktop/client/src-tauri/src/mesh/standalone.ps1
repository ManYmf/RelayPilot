# Helpers embedded in the Windows PowerShell worker. The server is a separate,
# explicitly selected Microsoft preview. No scripts from the archive are run.
function Get-MeshStandaloneManifest {
    return @{
        'sshd.exe'            = '00D61610A0965B42CC9A9CD401DAE8983FE77D5394697F074D776BB68CE6FF0A'
        'sshd-auth.exe'       = '6F1E5E4E8F245FA2F2884429AC26C458E3C6E102FA95B8AE629185688E49BA56'
        'sshd-session.exe'    = 'C4C664EAC726E23D82F6FF0039298B8F04457F38A7527669F10E2AE067268A1F'
        'sftp-server.exe'     = '5F5DF08DFA1FB659D0F6EB96F0F942C2BD0852670BA79FF9107578142568E2CF'
        'ssh-shellhost.exe'   = '536C16069098AC9570F3B1AD3A2573FBC66045A09E76FF44B7890748A859C4CA'
        'ssh-keygen.exe'      = 'A7370CACCFE212AF57F10F0B87E366A8977139DC08146106D2B80D1433B85B38'
        'libcrypto.dll'       = 'B4CBFD202D52EC0F094BFA328414C74B05B51234DF95D2EB42E5FDB47160C9B5'
        'sshd_config_default' = '796F518D1F4BB03D775DA710C259B518EB770D123133DBD6429CA7E14D3C224B'
        'moduli'              = '8F594B7E50F7BF0995B49BB6BF39C42BE527A2391113BF592AE4AD09A0648122'
        'LICENSE.txt'         = '568C41F330A50A7D2D2EBA9D3F7807CAAAF4E091705AB6652EC26A3F9D1ACFDB'
        'NOTICE.txt'          = '2CD5F5D0064BC909DFE0F0FC8F4787882C7C379F2730D89E5FAA0C2BC57C620B'
    }
}

function Assert-MeshStandaloneLocation {
    $parent = [Environment]::GetFolderPath('ProgramFiles')
    if ($standaloneDir -cne (Join-Path $parent 'RelayPilotMeshOpenSSH-10.4.0.0p1') -or
        ([IO.File]::GetAttributes($parent) -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid standalone OpenSSH location.'
    }
    # A relocated Program Files tree must not permit an untrusted user to
    # replace a checked runtime directory or pre-create the staging folder.
    $trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $sid = [Security.Principal.SecurityIdentifier]
    $acl = Get-Acl -LiteralPath $parent
    $read = [Security.AccessControl.FileSystemRights]'ReadAndExecute, Synchronize'
    if ($acl.GetOwner($sid).Value -notin $trusted -or ($acl.GetAccessRules($true,$true,$sid) | Where-Object {
        $_.AccessControlType -eq 'Allow' -and !($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
        $_.IdentityReference.Value -notin $trusted -and ([int]$_.FileSystemRights -band (-bnot [int]$read))
    })) { throw 'Unsafe Program Files permissions for standalone OpenSSH.' }
}

function New-MeshRuntimeSecurity([switch]$Directory) {
    if ($Directory) { $acl = [Security.AccessControl.DirectorySecurity]::new() }
    else { $acl = [Security.AccessControl.FileSecurity]::new() }
    # Session helpers execute as the paired user. Never apply this descriptor to keys.
    $acl.SetSecurityDescriptorSddlForm('O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)')
    return $acl
}

function Assert-MeshRuntimeSecurity($Item) {
    $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
    $actual = $Item.GetAccessControl().GetSecurityDescriptorSddlForm($sections)
    if ($actual.Replace('D:PAI','D:P') -cne (New-MeshRuntimeSecurity).GetSecurityDescriptorSddlForm($sections)) {
        throw 'Unexpected permissions on the standalone OpenSSH runtime.'
    }
}

function Assert-MeshRuntimeFiles([string]$Path) {
    $folder = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (!$folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Invalid standalone OpenSSH folder.'
    }
    Assert-MeshRuntimeSecurity $folder
    $hashes = Get-MeshStandaloneManifest
    $items = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction Stop)
    if ($items.Count -ne $hashes.Count) { throw 'Missing or unexpected standalone OpenSSH files.' }
    foreach ($item in $items) {
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $item.Name -cnotin $hashes.Keys) { throw 'Unexpected standalone OpenSSH file.' }
        Assert-MeshRuntimeSecurity $item
        if ((Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash -cne $hashes[$item.Name]) {
            throw 'Standalone OpenSSH runtime integrity check failed.'
        }
    }
    $sig = Get-AuthenticodeSignature -LiteralPath (Join-Path $Path 'sshd.exe')
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
        throw 'Standalone OpenSSH publisher verification failed.'
    }
}

function Assert-MeshStandalone {
    Assert-MeshStandaloneLocation
    Assert-MeshRuntimeFiles $standaloneDir
}

function Get-MeshReleaseResponse([Uri]$Uri) {
    $http = [Net.HttpWebRequest]::Create($Uri)
    $http.AllowAutoRedirect = $false
    $http.Timeout = 30000
    $http.ReadWriteTimeout = 30000
    $http.UserAgent = 'RelayPilot'
    return $http.GetResponse()
}

function Receive-MeshStandaloneZip([IO.MemoryStream]$Archive) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $uri = [Uri]'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip'
    $size = 6021393
    $clock = [Diagnostics.Stopwatch]::StartNew()
    for ($step = 0; $step -lt 3; $step++) {
        $response = Get-MeshReleaseResponse $uri
        try {
            if ([int]$response.StatusCode -in 301,302,303,307,308) {
                $uri = [Uri]$response.Headers['Location']
                if (!$uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or !$uri.IsDefaultPort -or $uri.UserInfo -or
                    $uri.Host -notin 'release-assets.githubusercontent.com','objects.githubusercontent.com') {
                    throw 'Unexpected standalone OpenSSH redirect.'
                }
                continue
            }
            if ([int]$response.StatusCode -ne 200 -or $response.ContentLength -notin -1,$size) {
                throw 'Unexpected standalone OpenSSH download response.'
            }
            $source = $response.GetResponseStream()
            $buffer = [byte[]]::new(131072)
            $last = -1
            while (($read = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
                if ($Archive.Length + $read -gt $size -or $clock.Elapsed.TotalSeconds -gt 300) {
                    throw 'Standalone OpenSSH download exceeded the allowed size or time.'
                }
                $Archive.Write($buffer, 0, $read)
                $percent = [int][Math]::Floor(100 * $Archive.Length / $size)
                if ($percent -ne $last) { Write-MeshProgress 'standalone' $percent; $last = $percent }
            }
            if ($Archive.Length -ne $size) { throw 'Incomplete standalone OpenSSH download.' }
            return
        } finally { $response.Dispose() }
    }
    throw 'Too many standalone OpenSSH redirects.'
}

function Assert-MeshStandaloneZip([IO.MemoryStream]$Archive) {
    $Archive.Position = 0
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash($Archive)).Replace('-', '') }
    finally { $sha.Dispose() }
    if ($digest -cne 'B67FF8BECD203502190EC42AC7787C24C2CD3325ED7700485FE7A1C83D2A7957') {
        throw 'Standalone OpenSSH ZIP integrity check failed.'
    }
}

function New-MeshRuntimeDirectory([string]$Path) {
    [IO.DirectoryInfo]::new($Path).Create((New-MeshRuntimeSecurity -Directory))
}

function New-MeshRuntimeFile([string]$Path) {
    return [IO.FileStream]::new($Path, 'CreateNew', 'Write', 'None', 4096, 'None', (New-MeshRuntimeSecurity))
}

function Install-MeshStandalone {
    Assert-MeshStandaloneLocation
    if (Test-Path -LiteralPath $standaloneDir) { Assert-MeshStandalone; return }
    $archive = [IO.MemoryStream]::new()
    try {
        Receive-MeshStandaloneZip $archive
        Write-MeshProgress 'standalone'
        Assert-MeshStandaloneZip $archive
        $archive.Position = 0
        Add-Type -AssemblyName System.IO.Compression
        $zip = [IO.Compression.ZipArchive]::new($archive, 'Read')
        try {
            $stage = $standaloneDir + '-' + [Guid]::NewGuid().ToString('N')
            New-MeshRuntimeDirectory $stage
            try {
                foreach ($name in (Get-MeshStandaloneManifest).Keys) {
                    $entry = $zip.GetEntry("OpenSSH-Win64/$name")
                    if (!$entry) { throw 'Missing standalone OpenSSH archive entry.' }
                    $file = New-MeshRuntimeFile (Join-Path $stage $name)
                    try {
                        $source = $entry.Open()
                        try { $source.CopyTo($file) } finally { $source.Dispose() }
                    } finally { $file.Dispose() }
                }
                Assert-MeshRuntimeFiles $stage
                [IO.Directory]::Move($stage, $standaloneDir)
            } catch {
                foreach ($name in (Get-MeshStandaloneManifest).Keys) { [IO.File]::Delete((Join-Path $stage $name)) }
                [IO.Directory]::Delete($stage, $false)
                throw
            }
        } finally { $zip.Dispose() }
    } finally { $archive.Dispose() }
}
