; Keep Tauri's per-user registration and never touch the registry before install.
!define MUI_CUSTOMFUNCTION_GUIINIT AetherValidateUpgrade

!macro NSIS_HOOK_PREFINISHPAGE
Function AetherValidateUpgrade
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  StrCmp $0 "" 0 inspectPath
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "DisplayName"
  StrCmp $1 "" done stale
  inspectPath:
  Call GetPreviousInstallLocation
  StrCmp $0 '$\"$PreviousInstallDir\uninstall.exe$\"' 0 stale
  IfFileExists "$PreviousInstallDir\uninstall.exe" 0 stale
  IfFileExists "$PreviousInstallDir\aether.exe" done stale
  stale:
    ; PageLeaveReinstall respects update mode and skips the old uninstaller.
    StrCpy $UpdateMode 1
    StrCpy $INSTDIR "$LOCALAPPDATA\Aether"
    MessageBox MB_OK|MB_ICONINFORMATION "旧安装文件或卸载程序缺失。将跳过旧卸载程序，安装成功后更新登记。项目和设置将保留。" /SD IDOK
  done:
FunctionEnd
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
    MessageBox MB_OK|MB_ICONINFORMATION "为保护本地项目，Aether 将保留数据、凭据和设置。可在应用内管理项目和清理历史。" /SD IDOK
    StrCpy $DeleteAppDataCheckboxState 0
  ${EndIf}
!macroend
