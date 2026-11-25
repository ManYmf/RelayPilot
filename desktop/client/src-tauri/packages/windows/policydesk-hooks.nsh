!define PREVIEW_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\RelayPilot Preview"
!define PREVIEW_PRODUCT_KEY "Software\RelayPilot Preview\RelayPilot Preview"
!define MUI_CUSTOMFUNCTION_GUIINIT RestorePreviewDirectory
Var PreviewInstallDir

Function RestorePreviewDirectory
  ReadRegStr $PreviewInstallDir HKLM "${PREVIEW_PRODUCT_KEY}" ""
  ReadRegStr $R0 HKLM "${PREVIEW_UNINSTALL_KEY}" "UninstallString"
  ${If} $PreviewInstallDir == ""
  ${OrIf} $R0 != "$\"$PreviewInstallDir\uninstall.exe$\""
    StrCpy $PreviewInstallDir ""
    Return
  ${EndIf}
  GetFullPathName $PreviewInstallDir "$PreviewInstallDir"
  ${If} $INSTDIR == "$PROGRAMFILES64\RelayPilot"
    StrCpy $INSTDIR $PreviewInstallDir
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  ; Silent installers skip the GUI initialization callback.
  ${If} ${Silent}
    Call RestorePreviewDirectory
    SetOutPath "$INSTDIR"
  ${EndIf}
  ${If} $PreviewInstallDir != ""
    GetFullPathName $R0 "$INSTDIR"
    ${If} $R0 != $PreviewInstallDir
      MessageBox MB_ICONSTOP|MB_OK "Upgrade RelayPilot Preview in its existing directory: $PreviewInstallDir" /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro MigratePreviewShortcut directory
  !insertmacro IsShortcutTarget "${directory}\RelayPilot Preview.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $R0
  ${If} $R0 = 1
    ${If} ${FileExists} "${directory}\RelayPilot.lnk"
      Delete "${directory}\RelayPilot Preview.lnk"
    ${Else}
      Rename "${directory}\RelayPilot Preview.lnk" "${directory}\RelayPilot.lnk"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $PreviewInstallDir != ""
    ; The new uninstaller owns the same executable and data directory.
    DeleteRegKey HKLM "${PREVIEW_UNINSTALL_KEY}"
    DeleteRegKey HKLM "${PREVIEW_PRODUCT_KEY}"
    DeleteRegKey /ifempty HKLM "Software\RelayPilot Preview"
    !insertmacro MigratePreviewShortcut "$SMPROGRAMS"
    !insertmacro MigratePreviewShortcut "$DESKTOP"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ReadRegStr $R0 HKLM "SYSTEM\CurrentControlSet\Services\relaypilot_preview_service" "ImagePath"
    ${If} $R0 != ""
      ClearErrors
      ExecWait '"$INSTDIR\resources\clash-verge-service-uninstall.exe"' $R1
      ${If} ${Errors}
      ${OrIf} $R1 != 0
        MessageBox MB_ICONSTOP "Could not remove the RelayPilot service. Remove it in RelayPilot Settings and retry."
        Abort
      ${EndIf}
    ${EndIf}
    nsExec::ExecToLog '"$SYSDIR\schtasks.exe" /Delete /TN "RelayPilot Preview" /F'
    Pop $R0
    nsExec::ExecToLog '"$SYSDIR\schtasks.exe" /Delete /TN "RelayPilot Preview (Admin)" /F'
    Pop $R0
  ${EndIf}
!macroend
