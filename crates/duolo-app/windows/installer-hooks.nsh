; Additions to Tauri's Windows installer (bundle.windows.nsis.installerHooks in tauri.windows.conf.json).

Var OldInstallDir

; Installing into another folder moves Duolo there: the copy in the folder it was in is removed first. Tauri's
; installer only does so when the user picks "uninstall" on its page about the version already installed, and would
; otherwise leave the old files behind without anything to uninstall them with.
; An update installs into the same folder and skips this. Tasks and settings are elsewhere and stay.
!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $OldInstallDir SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $OldInstallDir != ""
  ${AndIf} $OldInstallDir != $INSTDIR
  ${AndIf} ${FileExists} "$OldInstallDir\${MAINBINARYNAME}.exe"
  ${AndIf} ${FileExists} "$OldInstallDir\uninstall.exe"
    ; Only once the new folder can be written to: otherwise there would be no Duolo left at all.
    ClearErrors
    GetTempFileName $0 $INSTDIR
    ${IfNot} ${Errors}
      Delete $0
      ; Asks before it closes a running Duolo; the uninstaller, being silent, would not.
      !insertmacro CheckIfAppIsRunning "$OldInstallDir\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      ; With `_?=` it runs in place and is waited for, but can't remove itself and its folder.
      ; /KEEPAGENTS: see NSIS_HOOK_PREUNINSTALL.
      ExecWait '"$OldInstallDir\uninstall.exe" /S /KEEPAGENTS _?=$OldInstallDir' $0
      ${If} $0 = 0
        Delete "$OldInstallDir\uninstall.exe"
        RMDir "$OldInstallDir"
      ${EndIf}
      ; The new folder again, in case it is the old one under another name.
      SetOutPath $INSTDIR
    ${ElseIf} ${Silent}
      ; Would go on without the files, and point the shortcuts at the empty folder. With its window open the
      ; installer reports the first file it can't write itself.
      SetErrorLevel 2
      Quit
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

; Agents may be running without Duolo, in a program copied out of this folder so that updates leave it alone
; (holder_program in crates/duolo-pty/src/holder/place.rs): with Duolo gone nobody could get to them. An update runs
; this too, and lets them be; so does moving Duolo to another folder (/KEEPAGENTS, from the hook above).
!macro NSIS_HOOK_PREUNINSTALL
  ClearErrors
  ${GetOptions} $CMDLINE "/KEEPAGENTS" $0
  ${If} ${Errors}
  ${AndIf} $UpdateMode <> 1
    nsis_tauri_utils::KillProcessCurrentUser "duolo-hold.exe"
    Pop $0
    ; Its file is let go of a moment after it has ended.
    ${If} $0 = 0
      Sleep 500
    ${EndIf}
    RMDir /r "$LOCALAPPDATA\duolo-hold"
  ${EndIf}
  ClearErrors
!macroend
