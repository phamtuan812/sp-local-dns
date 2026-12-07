@echo off
setlocal EnableExtensions
title SP-Local-DNS - 1-Click Spotify Windows Desktop Installer
cd /d "%~dp0"

echo.
echo ============================================================
echo   SP-Local-DNS - 1-Click Spotify Windows Desktop Setup
echo   * Khong can cai Visual Studio / Python / Git
echo   * Tu chuyen ban Microsoft Store sang Win32 (neu can)
echo   * Tu tai sp_shield.dll + sp_launcher.exe & patch xpui.spa
echo   * Tu cap nhat shortcut Spotify tren Desktop / Start Menu
echo ============================================================
echo.

if exist "%~dp0win-desktop\install-win-desktop.ps1" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win-desktop\install-win-desktop.ps1"
) else (
    echo [INFO] Standalone mode: fetching latest installer from GitHub...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $s = Invoke-RestMethod 'https://raw.githubusercontent.com/phamtuan812/sp-local-dns/main/win-desktop/install-win-desktop.ps1'; $f = Join-Path $env:TEMP 'sp-install-win-desktop.ps1'; [IO.File]::WriteAllText($f, $s, (New-Object System.Text.UTF8Encoding $false)); & $f"
)

echo.
echo ============================================================
echo   Hoan tat! Tu gio cu mo thang icon Spotify nhu binh thuong.
echo ============================================================
pause
endlocal
