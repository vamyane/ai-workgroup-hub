; AI Workgroup Hub Windows NSIS Installer (per-user, no admin required)
Unicode True
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !error "APP_VERSION must be defined"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef APP_ICON
  !error "APP_ICON must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif

Name "AI 工作群"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\AIWorkgroupHub"
InstallDirRegKey HKCU "Software\AIWorkgroupHub" "InstallDir"
RequestExecutionLevel user
BrandingText "AI 工作群 v${APP_VERSION}"

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "AI 工作群"
VIAddVersionKey "FileDescription" "AI 工作群 安装程序"
VIAddVersionKey "FileVersion" "${APP_VERSION}.0"
VIAddVersionKey "ProductVersion" "${APP_VERSION}.0"
VIAddVersionKey "OriginalFilename" "AIWorkgroupHub-Setup-v${APP_VERSION}-win-x64.exe"
VIAddVersionKey "LegalCopyright" "MIT License"

!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\AI工作群.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 AI 工作群"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Section "AI 工作群 主程序（必需）" SecCore
  SectionIn RO
  SetOutPath "$INSTDIR"

  ; Preserve user data directory across upgrades; only refresh app bundle
  RMDir /r "$INSTDIR\resources\app"

  File /r "${STAGE_DIR}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\AI 工作群"
  CreateShortcut "$SMPROGRAMS\AI 工作群\AI 工作群.lnk" "$INSTDIR\AI工作群.exe" "" "$INSTDIR\AI工作群.exe" 0
  CreateShortcut "$SMPROGRAMS\AI 工作群\卸载 AI 工作群.lnk" "$INSTDIR\Uninstall.exe"

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0

  WriteRegStr HKCU "Software\AIWorkgroupHub" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "DisplayName" "AI 工作群"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "Publisher" "AI Workgroup Hub"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "DisplayIcon" "$INSTDIR\AI工作群.exe,0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "NoRepair" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub" "EstimatedSize" "$0"
SectionEnd

Section "创建桌面快捷方式" SecDesktop
  CreateShortcut "$DESKTOP\AI工作群.lnk" "$INSTDIR\AI工作群.exe" "" "$INSTDIR\AI工作群.exe" 0
SectionEnd

LangString DESC_SecCore ${LANG_SIMPCHINESE} "安装 AI 工作群 主程序、内置运行时及开始菜单快捷方式（升级时自动保留 data 目录）。"
LangString DESC_SecDesktop ${LANG_SIMPCHINESE} "在桌面创建 AI 工作群 快捷方式。"
LangString DESC_SecCore ${LANG_ENGLISH} "Install AI Workgroup Hub core files, bundled runtime, and Start Menu shortcuts (preserves data/ on upgrade)."
LangString DESC_SecDesktop ${LANG_ENGLISH} "Create a Desktop shortcut for AI Workgroup Hub."

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecCore} $(DESC_SecCore)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} $(DESC_SecDesktop)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  Delete "$DESKTOP\AI工作群.lnk"
  RMDir /r "$SMPROGRAMS\AI 工作群"

  RMDir /r "$INSTDIR\resources\app"
  RMDir "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\AI工作群.exe"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\LICENSE*"
  Delete "$INSTDIR\version"

  IfFileExists "$INSTDIR\data\*.*" 0 skip_data
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除本地聊天记录与配置数据（data 目录）？$\r$\n选「否」可保留数据以便日后重装恢复。" /SD IDNO IDNO skip_data
  RMDir /r "$INSTDIR\data"
skip_data:

  RMDir "$INSTDIR"

  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\AIWorkgroupHub"
  DeleteRegKey HKCU "Software\AIWorkgroupHub"
SectionEnd
