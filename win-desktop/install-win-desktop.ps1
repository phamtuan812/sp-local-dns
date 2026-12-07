param(
    [switch]$MigrateFromStore,
    [switch]$Uninstall,
    [switch]$Rebuild,
    [switch]$DebugLog,
    [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$WinDir     = Split-Path -Parent $MyInvocation.MyCommand.Path
$SpotifyDir = Join-Path $env:APPDATA "Spotify"
$SpotifyExe = Join-Path $SpotifyDir "Spotify.exe"
$XpuiSpa    = Join-Path $SpotifyDir "Apps\xpui.spa"
$DllSrc     = Join-Path $WinDir "native\sp_shield.dll"
$ExeSrc     = Join-Path $WinDir "native\sp_launcher.exe"
$CfgSrc     = Join-Path $WinDir "sp-win-config.ini"

function Section($m) { Write-Host ""; Write-Host "==== $m ====" -ForegroundColor Cyan }
function Ok($m)      { Write-Host "[ OK ] $m" -ForegroundColor Green }
function Info($m)    { Write-Host "[INFO] $m" -ForegroundColor Yellow }
function Fail($m)    { Write-Host "[FAIL] $m" -ForegroundColor Red }

function Stop-Spotify {
    $procs = Get-Process -Name "Spotify" -ErrorAction SilentlyContinue
    if ($procs) {
        Info "Stopping Spotify ($($procs.Count) processes)..."
        $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }
}

function Update-SpotifyShortcuts([string]$TargetPath) {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcutPaths = @(
        (Join-Path ([Environment]::GetFolderPath("Desktop")) "Spotify.lnk"),
        (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Spotify.lnk")
    )
    foreach ($lnkPath in $shortcutPaths) {
        if (Test-Path $lnkPath) {
            try {
                $sc = $wsh.CreateShortcut($lnkPath)
                $sc.TargetPath = $TargetPath
                $sc.WorkingDirectory = $SpotifyDir
                $sc.IconLocation = "$SpotifyExe,0"
                $sc.Save()
                Ok "Updated shortcut -> $lnkPath ($TargetPath)"
            } catch {
                Info "Could not update shortcut $lnkPath : $($_.Exception.Message)"
            }
        }
    }
}

if ($Uninstall) {
    Section "Uninstalling SP-Local-DNS Windows Desktop Shield"
    Stop-Spotify
    $origElf = Join-Path $SpotifyDir "chrome_elf_orig.dll"
    $curElf  = Join-Path $SpotifyDir "chrome_elf.dll"
    if (Test-Path $origElf) {
        Move-Item $origElf $curElf -Force
        Ok "Restored original chrome_elf.dll"
    }
    foreach ($f in @("sp_shield.dll", "sp_launcher.exe", "dpapi.dll", "version.dll", "sp-win-config.ini", "sp-win-shield.log")) {
        $p = Join-Path $SpotifyDir $f
        if (Test-Path $p) { Remove-Item $p -Force; Ok "Removed $p" }
    }
    if (Test-Path $SpotifyExe) {
        Update-SpotifyShortcuts $SpotifyExe
    }
    if (Test-Path $XpuiSpa) {
        & python (Join-Path $WinDir "patch_xpui.py") --spa $XpuiSpa --restore
    }
    if (-not $NoLaunch -and (Test-Path $SpotifyExe)) {
        Start-Process -FilePath $SpotifyExe -WorkingDirectory $SpotifyDir
    }
    Ok "Uninstall complete."
    exit 0
}

Section "Checking Spotify installation"
$uwp = Get-AppxPackage -Name "*Spotify*" -ErrorAction SilentlyContinue
if ($uwp -and -not (Test-Path $SpotifyExe)) {
    if (-not $MigrateFromStore) {
        Fail "Detected Microsoft Store (UWP) Spotify ($($uwp.Version)). UWP folder is read-only."
        Write-Host "Re-run with -MigrateFromStore to uninstall Store version and install official Win32 Spotify:" -ForegroundColor Yellow
        Write-Host "  .\install-win-desktop.ps1 -MigrateFromStore" -ForegroundColor Green
        exit 1
    }
    Stop-Spotify
    Info "Removing Microsoft Store Spotify ($($uwp.Name))..."
    $uwp | Remove-AppxPackage
    Ok "Removed Store Spotify."

    $setupExe = Join-Path $env:TEMP "SpotifySetup.exe"
    Info "Downloading official Win32 SpotifySetup.exe..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri "https://download.scdn.co/SpotifySetup.exe" -OutFile $setupExe -UseBasicParsing
    Info "Running SpotifySetup.exe (installs to $SpotifyDir)..."
    Start-Process -FilePath $setupExe
    for ($i = 0; $i -lt 90; $i++) {
        if ((Test-Path $SpotifyExe) -and (Test-Path $XpuiSpa)) { break }
        Start-Sleep -Seconds 2
    }
    if (-not (Test-Path $SpotifyExe)) {
        Fail "Spotify Win32 did not finish installing into $SpotifyDir within timeout. Finish installer then re-run."
        exit 1
    }
    Start-Sleep -Seconds 3
    Ok "Win32 Spotify installed at $SpotifyDir"
}

if (-not (Test-Path $SpotifyExe)) {
    Fail "Win32 Spotify not found at $SpotifyExe. Install Win32 Spotify or run with -MigrateFromStore."
    exit 1
}
$ver = (Get-Item $SpotifyExe).VersionInfo.FileVersion
Ok "Found Win32 Spotify $ver at $SpotifyDir"

Section "Building / verifying native x64 sp_shield.dll + sp_launcher.exe"
if ($Rebuild -or -not (Test-Path $DllSrc) -or -not (Test-Path $ExeSrc)) {
    & (Join-Path $WinDir "build_dll.ps1")
} else {
    Ok "Using existing $DllSrc + $ExeSrc (pass -Rebuild to recompile)"
}

Section "Deploying sp_shield.dll + sp_launcher.exe + config + XPUI patch"
Stop-Spotify

# Clean up any legacy proxy DLLs and restore original chrome_elf.dll if backed up
$origElf = Join-Path $SpotifyDir "chrome_elf_orig.dll"
if (Test-Path $origElf) {
    Move-Item $origElf (Join-Path $SpotifyDir "chrome_elf.dll") -Force
}
foreach ($old in @("version.dll", "dpapi.dll")) {
    $oldPath = Join-Path $SpotifyDir $old
    if (Test-Path $oldPath) { Remove-Item $oldPath -Force }
}

Copy-Item $DllSrc (Join-Path $SpotifyDir "sp_shield.dll") -Force
Copy-Item $ExeSrc (Join-Path $SpotifyDir "sp_launcher.exe") -Force
$cfgText = Get-Content $CfgSrc -Raw
if ($DebugLog) {
    $cfgText = $cfgText -replace 'debug=0', 'debug=1'
}
[System.IO.File]::WriteAllText((Join-Path $SpotifyDir "sp-win-config.ini"), $cfgText, (New-Object System.Text.UTF8Encoding $false))
Remove-Item (Join-Path $SpotifyDir "sp-win-shield.log") -Force -ErrorAction SilentlyContinue
Ok "Deployed sp_shield.dll + sp_launcher.exe + sp-win-config.ini to $SpotifyDir"

Update-SpotifyShortcuts (Join-Path $SpotifyDir "sp_launcher.exe")

if (Test-Path $XpuiSpa) {
    & python (Join-Path $WinDir "patch_xpui.py") --spa $XpuiSpa
} else {
    Info "xpui.spa not found at $XpuiSpa (skipped UI patch)."
}

if (-not $NoLaunch) {
    Section "Launching Spotify via sp_launcher.exe"
    Start-Process -FilePath (Join-Path $SpotifyDir "sp_launcher.exe") -WorkingDirectory $SpotifyDir
    Ok "Spotify launched with SP-Local-DNS Windows Desktop Shield."
}
