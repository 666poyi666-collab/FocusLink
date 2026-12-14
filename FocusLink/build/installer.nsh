; FocusLink NSIS process policy.
;
; Never enumerate every process named FocusLink.exe. Smoke builds and another
; Windows account may legitimately run the same filename. Instead, ask only the
; current user's instances to exit, then force-close that user's remaining
; Electron children. This also covers the inner process of a portable build.

; v1.9.5：安装版自带 `focuslink` 命令。别名由应用启动时写进
; %LOCALAPPDATA%\Microsoft\WindowsApps（当前用户 PATH 默认包含该目录），
; 这里只负责卸载时把别名清掉，绝不改用户 PATH。
!macro customUnInstall
  DetailPrint `Removing focuslink command alias...`
  Delete "$LOCALAPPDATA\Microsoft\WindowsApps\focuslink.cmd"
!macroend

!macro closeCurrentUserFocusLink
  DetailPrint `Closing current-user "${PRODUCT_NAME}" processes...`
  ; A clean install and an already closed app need no shutdown sleeps.
  nsExec::Exec /TIMEOUT=5000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if (Get-Process -Name 'FocusLink' -ErrorAction SilentlyContinue) { exit 1 }; exit 10"`
  Pop $R1
  StrCmp $R1 "10" focuslink_no_processes
  ; The old uninstaller can run elevated and may not match TASKKILL's textual
  ; USERNAME filter. Resolve the current user's profile and stop only FocusLink
  ; processes whose executable path is inside that profile (including temp smoke
  ; installs). Other Windows accounts and unrelated paths are untouched.
  nsExec::Exec /TIMEOUT=10000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$profileRoot=[Environment]::GetFolderPath('UserProfile').TrimEnd('\')+'\'; Get-Process -Name 'FocusLink' -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$profileRoot, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { $$_.CloseMainWindow() | Out-Null }"`
  Pop $R1
  Sleep 1200

  nsExec::Exec /TIMEOUT=10000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$profileRoot=[Environment]::GetFolderPath('UserProfile').TrimEnd('\')+'\'; Get-Process -Name 'FocusLink' -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$profileRoot, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force"`
  Pop $R1
  Sleep 1200

  ; TASKKILL reports process owners as DOMAIN\user (or COMPUTER\user). A bare
  ; %USERNAME% filter can miss every Electron process and leave the stock
  ; installer to show its misleading "end process and retry" page.
  nsExec::Exec /TIMEOUT=10000 `$SYSDIR\cmd.exe /d /c taskkill /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERDOMAIN%\%USERNAME%"`
  Pop $R1
  ; Electron has a main process, tray/mini windows and Chromium children.
  ; Give the graceful close enough time to flush SQLite before forcing it.
  Sleep 1200

  ; /IM targets every Electron child with the same image name. Do not add /T:
  ; walking the Chromium process tree can hang while children are exiting.
  nsExec::Exec /TIMEOUT=10000 `$SYSDIR\cmd.exe /d /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERDOMAIN%\%USERNAME%"`
  Pop $R1
  Sleep 1200

  ; A renderer can respawn while the main process is leaving. One bounded
  ; second pass prevents the old uninstaller from opening its retry dialog.
  nsExec::Exec /TIMEOUT=10000 `$SYSDIR\cmd.exe /d /c taskkill /f /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERDOMAIN%\%USERNAME%"`
  Pop $R1
  Sleep 800

  ; Tray shutdown and Chromium teardown can briefly respawn a same-user child.
  ; Keep draining only executables under the current profile until the process
  ; set is stable, before the bundled old uninstaller gets a chance to run its
  ; own less reliable process check.
  nsExec::Exec /TIMEOUT=10000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$profileRoot=[Environment]::GetFolderPath('UserProfile').TrimEnd('\')+'\'; for($$attempt=0; $$attempt -lt 8; $$attempt++){ $$remaining=@(Get-Process -Name 'FocusLink' -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$profileRoot, [System.StringComparison]::OrdinalIgnoreCase) }); if($$remaining.Count -eq 0){ break }; $$remaining | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 400 }"`
  Pop $R1
  Sleep 800
  focuslink_no_processes:
!macroend

; Assisted installers can execute the install section inside a UAC inner
; instance, where CHECK_APP_RUNNING is deliberately skipped. customInit runs in
; both paths, so this is the mandatory close point.
!macro customInit
  ReadEnvStr $R9 "FOCUSLINK_INSTALLER_SKIP_CLOSE"
  StrCmp $R9 "1" focuslink_init_done

  !insertmacro closeCurrentUserFocusLink

  ; v0.12.17's old uninstaller performs a broken global nsProcess scan. Make
  ; only descendants of this setup process bypass that legacy check. The
  ; environment change disappears with setup and is never persisted.
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("FOCUSLINK_INSTALLER_SKIP_CLOSE", "1").r0'

  focuslink_init_done:
!macroend

!macro customCheckAppRunning
  ReadEnvStr $R9 "FOCUSLINK_INSTALLER_SKIP_CLOSE"
  StrCmp $R9 "1" focuslink_check_done

  ; Standalone uninstallers do not run customInit.
  !insertmacro closeCurrentUserFocusLink

  focuslink_check_done:
!macroend

; Electron Builder retries a failing old uninstaller five times and normally
; shows MB_RETRYCANCEL before customUnInstallCheck runs. Our reproducible legacy
; failure is exit code 2 after all payloads were already removed while the old
; process still held the empty installation root as its working directory.
; This hook is injected at retry exhaustion so that known-safe recovery happens
; before any misleading Retry dialog is displayed.
!macro customUninstallRetryExhausted
  IfErrors focuslink_retry_recovery_done
  StrCmp $R0 "2" 0 focuslink_retry_recovery_done
  ${if} $installationDir != ""
    ; Only overwrite the registry-derived installation path after legacy removal.
    StrCmp $installationDir "$INSTDIR" 0 focuslink_retry_recovery_done
    IfFileExists "$installationDir\${APP_EXECUTABLE_FILENAME}" focuslink_retry_recovery_done
    IfFileExists "$installationDir\resources\app.asar" focuslink_retry_recovery_done
    StrCpy $R0 0
    ClearErrors
  ${endif}
  focuslink_retry_recovery_done:
!macroend

; The stock result handler delegates to this macro whenever it exists, so it
; must preserve launch failures and all unknown non-zero exit codes.
!macro customUnInstallCheck
  IfErrors focuslink_uninstall_launch_failed 0
  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
    SetErrorLevel 2
    Quit
  ${endif}
  Goto focuslink_uninstall_check_done

  focuslink_uninstall_launch_failed:
  DetailPrint `Uninstall was not successful. Not able to launch uninstaller.`
  SetErrorLevel 2
  Quit

  focuslink_uninstall_check_done:
!macroend

; The copy and registry writes are separate. Never report a partial upgrade as success.
!macro customInstall
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 focuslink_incomplete
  IfFileExists "$INSTDIR\resources\app.asar" 0 focuslink_incomplete
  ReadRegStr $R8 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
  StrCmp $R8 "${VERSION}" focuslink_verified
  focuslink_incomplete:
    DetailPrint "FocusLink ${VERSION}: installation verification failed."
    IfSilent focuslink_install_error
    MessageBox MB_OK|MB_ICONSTOP "FocusLink ${VERSION} 安装不完整。请退出应用后重新运行安装程序。"
    focuslink_install_error:
    SetErrorLevel 3
    Quit
  focuslink_verified:
!macroend
