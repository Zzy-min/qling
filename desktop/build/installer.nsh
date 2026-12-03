; Qling Desktop + CLI Unified NSIS Installer Hooks
; Registers $INSTDIR\resources\cli into user-level HKCU\Environment PATH
; without requiring Administrator elevation, and broadcasts WM_SETTINGCHANGE.

!include "LogicLib.nsh"
!include "WinMessages.nsh"

!macro customInstall
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCpy $1 "$INSTDIR\resources\cli"
  ${If} $0 == ""
    WriteRegExpandStr HKCU "Environment" "Path" "$1"
  ${Else}
    ; Avoid duplicate PATH entries
    Push "$0"
    Push "$1"
    Call StrStr
    Pop $2
    ${If} $2 == ""
      WriteRegExpandStr HKCU "Environment" "Path" "$0;$1"
    ${EndIf}
  ${EndIf}
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro customUnInstall
  ReadRegStr $0 HKCU "Environment" "Path"
  StrCpy $1 "$INSTDIR\resources\cli"
  ${If} $0 != ""
    Push "$0"
    Push ";$1"
    Call un.StrRep
    Pop $0
    Push "$0"
    Push "$1;"
    Call un.StrRep
    Pop $0
    Push "$0"
    Push "$1"
    Call un.StrRep
    Pop $0
    WriteRegExpandStr HKCU "Environment" "Path" "$0"
  ${EndIf}
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
!macroend
