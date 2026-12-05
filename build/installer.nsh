; Luma's installer runs per user, but the stock electron-builder check only
; looks for processes whose executable lives under the *new* install directory.
; A copy started from another folder (an older install on another drive, a
; portable folder) is never matched, and a half-killed Electron tree can leave
; the install stuck on "LumaBrowser cannot be closed".
;
; Closing by image name covers every copy, and doing it in two steps lets the
; browser flush its profile before the leftovers are force-killed.
!macro customCheckAppRunning
  ; An in-app update quits before the installer starts, but profile flushing can
  ; keep the process alive for a moment. Force-killing it leaves a stale taskbar
  ; button behind (a blank icon), so the graceful window is generous and the
  ; forced kill only runs afterwards.
  nsExec::Exec `"$SYSDIR\taskkill.exe" /IM "${APP_EXECUTABLE_FILENAME}" /T`
  Sleep 3000
  nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /T`
  Sleep 800

  ; An update relaunches the app right after the files are swapped. A relaunch
  ; that races the old process cannot take the single-instance lock, and two
  ; Chromium processes on one profile fight over the GPU cache and crash the UI,
  ; so the installer only continues once no copy is left running.
  StrCpy $R0 0
  ${Do}
    nsExec::Exec `"$SYSDIR\cmd.exe" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /NH | "$SYSDIR\find.exe" /I "${APP_EXECUTABLE_FILENAME}" >NUL`
    Pop $R1
    ${If} $R1 != 0
      ${ExitDo}
    ${EndIf}
    Sleep 500
    IntOp $R0 $R0 + 1
  ${LoopWhile} $R0 < 20
!macroend
