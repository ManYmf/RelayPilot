#Requires -Version 7.0
$ErrorActionPreference = 'Stop'
$cache = Join-Path (Split-Path -Parent $PSScriptRoot) '.buildcache'
$source = Join-Path $cache 'downloads/tauri-2.12.3.nsi'
if (!(Test-Path -LiteralPath $source) -or
    (Get-FileHash -LiteralPath $source).Hash -ne '8AE02C66F8ADB4A0D15D97F984FBACD2B44262D8A4D03FEFAF6177F67F7008E5') {
    throw 'Missing or unexpected Tauri installer template. Run build/setup.ps1 first.'
}
# Tauri's ordinary hooks run after page selection. Attach the default launch
# policy before the passive downgrade guard, without forking the full template.
$template = [IO.File]::ReadAllText($source).Replace("`r`n", "`n")
$guard = '  ; Abort downgrades if they are disabled, in the modes that skip the reinstall page choice:'
$check = '  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"'
$success = 'Function .onInstSuccess'
$checkStart = $template.IndexOf($check, [StringComparison]::Ordinal)
if (!$template.Contains($guard) -or !$template.Contains($success) -or
    $checkStart -lt $template.IndexOf('Section Install', [StringComparison]::Ordinal) -or
    $checkStart -gt $template.IndexOf($success, [StringComparison]::Ordinal)) {
    throw 'Unexpected Tauri NSIS installer layout.'
}
$template = $template.Remove($checkStart, $check.Length).Insert($checkStart, '  !insertmacro RELAYPILOT_CHECK_RUNNING')
$template = $template.Replace($guard, "  !insertmacro RELAYPILOT_DEFAULT_INSTALL`n`n$guard")
$template = $template.Replace($success, "$success`n  !insertmacro RELAYPILOT_AFTER_INSTALL")
[IO.File]::WriteAllText((Join-Path $cache 'relaypilot-installer.nsi'), $template, [Text.UTF8Encoding]::new($false))
