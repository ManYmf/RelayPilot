$ErrorActionPreference = 'Stop'
$signature = Get-AuthenticodeSignature -LiteralPath $env:RELAY_ATRUST_EXE
if ($signature.Status -ne 'Valid' -or
    $signature.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Sangfor Technologies Inc\.(?:,|$)' -or
    (Get-Item -LiteralPath $env:RELAY_ATRUST_EXE).VersionInfo.OriginalFilename -ine 'aTrustTray.exe') {
    exit 1
}
