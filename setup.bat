@echo off
setlocal EnableExtensions
title SP-Local-DNS - Chon phien ban cai dat
cd /d "%~dp0"

:MENU
cls
echo.
echo ============================================================
echo   SP-Local-DNS - Chon ban phu hop voi thiet bi cua ban
echo ============================================================
echo.
echo   [1] Web Browser (Chrome / Edge / Brave - open.spotify.com)
echo       - Khong can chay server, cai Extension trong 10 giay
echo.
echo   [2] Windows Desktop App (App Spotify tren Windows)
echo       - Chan ads + telemetry + auto-update ngay trong app
echo       - Tu ho tro chuyen tu ban Microsoft Store sang Win32
echo.
echo   [3] iOS / iPadOS - Che do LAN (PC va iPhone chung Wi-Fi)
echo       - Chay Split-DNS + HTTP/2 Proxy + Portal (:8089)
echo.
echo   [4] iOS / iPadOS - Che do Public IP / VPS (Wi-Fi + 4G/5G)
echo       - Chay truc tiep hoac cai Windows Service 24/7
echo.
echo   [5] Go cai dat Windows Desktop Shield (khoi phuc goc)
echo   [0] Thoat
echo.
echo ============================================================
set "CH="
set /p CH="Chon [1-5, 0=Thoat]: "

if "%CH%"=="1" goto OPT_WEB
if "%CH%"=="2" goto OPT_WIN
if "%CH%"=="3" goto OPT_IOS_LAN
if "%CH%"=="4" goto OPT_IOS_PUB
if "%CH%"=="5" goto OPT_WIN_UNINSTALL
if "%CH%"=="0" goto END
goto MENU

:OPT_WEB
echo.
echo === [1] CAI EXTENSION CHO TRINH DUYET (Chrome / Edge / Brave) ===
echo   1. Mo trinh duyet -> truy cap chrome://extensions (hoac edge://extensions)
echo   2. Bat cong tac "Developer mode" o goc phai tren
echo   3. Bam "Load unpacked" -> chon thu muc:
echo      %~dp0web-extension
echo   4. Mo https://open.spotify.com -> bam icon SP Local Web Shield
echo.
explorer "%~dp0web-extension"
pause
goto MENU

:OPT_WIN
echo.
echo === [2] CAI SHIELD CHO APP SPOTIFY DESKTOP (WINDOWS) ===
echo   [1] Cai / cap nhat (da co Spotify Win32 tai %%APPDATA%%\Spotify)
echo   [2] Chuyen tu ban Microsoft Store (UWP) sang Win32 va cai luon
echo   [3] Cai + bat log debug realtime (sp-win-shield.log)
echo   [0] Quay lai
echo.
set "WCH="
set /p WCH="Chon [1-3, default=2]: "
if "%WCH%"=="" set WCH=2
if "%WCH%"=="0" goto MENU
if "%WCH%"=="1" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win-desktop\install-win-desktop.ps1"
) else if "%WCH%"=="2" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win-desktop\install-win-desktop.ps1" -MigrateFromStore
) else if "%WCH%"=="3" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win-desktop\install-win-desktop.ps1" -MigrateFromStore -DebugLog
)
echo.
pause
goto MENU

:OPT_IOS_LAN
echo.
echo === [3] CHAY SERVER CHO iOS / iPadOS (CHE DO LAN) ===
echo Dang nang quyen Administrator de mo cong 53/443/853/8089...
powershell -NoProfile -Command "Start-Process powershell -Verb RunAs -ArgumentList '-NoExit -NoProfile -ExecutionPolicy Bypass -File \"%~dp0start.ps1\" -AddFirewall'"
echo.
pause
goto MENU

:OPT_IOS_PUB
echo.
echo === [4] CHAY SERVER CHO iOS / iPadOS (PUBLIC IP / VPS) ===
echo   [1] Chay truc tiep tren may nay (tu do Public IP + mo Firewall)
echo   [2] Cai 1-shot thanh Windows Service (NSSM) tren VPS (install-vps.bat)
echo   [0] Quay lai
echo.
set "PCH="
set /p PCH="Chon [1-2, default=2]: "
if "%PCH%"=="" set PCH=2
if "%PCH%"=="0" goto MENU
if "%PCH%"=="1" (
    powershell -NoProfile -Command "Start-Process powershell -Verb RunAs -ArgumentList '-NoExit -NoProfile -ExecutionPolicy Bypass -File \"%~dp0start.ps1\" -Public -AddFirewall'"
) else (
    call "%~dp0install-vps.bat"
)
echo.
pause
goto MENU

:OPT_WIN_UNINSTALL
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win-desktop\install-win-desktop.ps1" -Uninstall
echo.
pause
goto MENU

:END
endlocal
