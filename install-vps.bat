@echo off
setlocal

:: --- self-elevate to Administrator ---
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

title SP-Local-DNS VPS Installer
cd /d "%~dp0"

echo.
echo ==========================================================
echo   SP-Local-DNS - one-shot VPS installer
echo   This will:
echo     * install Node, Python, Tailscale, NSSM
echo     * deploy project to C:\sp-local-dns
echo     * ask you to log into Tailscale
echo     * lock firewall to the Tailscale interface only
echo     * install Windows service SpLocalDns and start it
echo ==========================================================
echo.
pause

if exist "%~dp0install-vps.ps1" (
    echo [bat] Running LOCAL install-vps.ps1 ...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-vps.ps1"
) else (
    echo [bat] ERROR: install-vps.ps1 not found beside this batch file.
)

echo.
echo ==========================================================
echo  Installer finished. Review output above for any [FAIL].
echo ==========================================================
pause
endlocal
