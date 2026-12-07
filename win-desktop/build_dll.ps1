param(
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$WinDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ShieldCpp   = Join-Path $WinDir "native\sp_shield.cpp"
$LauncherCpp = Join-Path $WinDir "native\sp_launcher.cpp"
if (-not $OutDir) {
    $OutDir = Join-Path $WinDir "native"
}
$OutDll = Join-Path $OutDir "sp_shield.dll"
$OutExe = Join-Path $OutDir "sp_launcher.exe"

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vcvars = ""
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($vsPath) {
        $cand = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
        if (Test-Path $cand) { $vcvars = $cand }
    }
}
if (-not $vcvars) {
    foreach ($drive in @("C:", "D:", "E:")) {
        foreach ($ed in @("BuildTools", "Community", "Professional", "Enterprise")) {
            $cand = "$drive\Microsoft Visual Studio\2022\$ed\VC\Auxiliary\Build\vcvars64.bat"
            if (Test-Path $cand) { $vcvars = $cand; break }
        }
        if ($vcvars) { break }
    }
}
if (-not $vcvars) {
    throw "MSVC x64 vcvars64.bat not found. Install Visual Studio Build Tools (Desktop C++ x64)."
}

$objDir = Join-Path $WinDir "native\build"
New-Item -ItemType Directory -Force -Path $objDir | Out-Null

$batPath = Join-Path $objDir "build_cmd.bat"
$batContent = @"
@echo off
call "$vcvars" >nul
if errorlevel 1 exit /b 1
cl /nologo /std:c++20 /O2 /W4 /permissive- /MT /LD /EHsc "$ShieldCpp" /Fo"$objDir\sp_shield.obj" /Fe"$OutDll" /link /IMPLIB:"$objDir\sp_shield.lib" /OPT:REF /OPT:ICF
if errorlevel 1 exit /b 1
cl /nologo /std:c++20 /O2 /W4 /permissive- /MT /EHsc "$LauncherCpp" /Fo"$objDir\sp_launcher.obj" /Fe"$OutExe" /link /SUBSYSTEM:WINDOWS /OPT:REF /OPT:ICF
exit /b %errorlevel%
"@
[System.IO.File]::WriteAllText($batPath, $batContent, (New-Object System.Text.ASCIIEncoding))

Write-Host "[BUILD] Compiling x64 sp_shield.dll + sp_launcher.exe using MSVC..."
cmd /c "`"$batPath`""
if ($LASTEXITCODE -ne 0) {
    throw "MSVC build failed with exit code $LASTEXITCODE"
}

$dllInfo = Get-Item $OutDll
$exeInfo = Get-Item $OutExe
Write-Host "[OK] Built $($dllInfo.FullName) ($($dllInfo.Length) bytes)"
Write-Host "[OK] Built $($exeInfo.FullName) ($($exeInfo.Length) bytes)"
