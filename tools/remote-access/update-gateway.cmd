@echo off
rem ============================================================
rem  DSH Pal PC gateway - manual update entry (double-click)
rem
rem  WHY ASCII ONLY: cmd.exe reads .cmd with the active OEM code
rem  page (936 on zh-CN). Chinese text inside the file shows as
rem  garbage before "chcp 65001" can take effect, so the file body
rem  stays ASCII and all Chinese comes from the node process.
rem
rem  WHY the window is allowed here: this is a DELIBERATE
rem  double-click entry, so a console window is expected and
rem  correct. Background/automatic paths must stay zero-window
rem  (wscript + .vbs), see AGENTS rule R-13.
rem ============================================================
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] node.exe not found in PATH.
    echo Install Node.js 22+ from https://nodejs.org/ and run this again.
    pause
    exit /b 1
)

echo.
echo === DSH Pal gateway - update helper ===
echo.
node update-cli.mjs status
echo.

choice /c YN /n /m "Apply the newest published version now? [Y/N] "
if errorlevel 2 goto :done

echo.
node update-cli.mjs apply
echo.
echo If the gateway is restarting, the phone may reconnect for a few seconds.
echo Reopen this window and choose N to review the result with "status".

:done
echo.
echo Press any key to close this window.
pause >nul
endlocal
