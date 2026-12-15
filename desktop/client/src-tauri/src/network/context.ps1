# Read only the active Windows network names and the local editor flag chosen by the user.
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$profiles = @()
if ($env:RP_PROFILES -eq '1') {
  $profiles = @(Get-NetConnectionProfile | Select-Object -First 12 -ExpandProperty Name)
}
$code = $false
if ($env:RP_EDITOR -eq '1') {
  $session = (Get-Process -Id $PID).SessionId
  $code = [bool](Get-Process -Name Code -ErrorAction SilentlyContinue | Where-Object SessionId -eq $session | Select-Object -First 1)
}
@{names=$profiles; codeOpen=$code} | ConvertTo-Json -Compress
