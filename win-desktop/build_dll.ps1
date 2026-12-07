param(
    [string]$OutDll = ""
)

$ErrorActionPreference = "Stop"
$WinDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$SrcCpp = Join-Path $WinDir "native\version_proxy.cpp"
if (-not $OutDll) {
    $OutDll = Join-Path $WinDir "native\version.dll"
}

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
cl /nologo /std:c++20 /O2 /W4 /permissive- /MT /LD /EHsc "$SrcCpp" /Fo"$objDir\version_proxy.obj" /Fe"$OutDll" /link /IMPLIB:"$objDir\version.lib" /OPT:REF /OPT:ICF
exit /b %errorlevel%
"@
[System.IO.File]::WriteAllText($batPath, $batContent, (New-Object System.Text.ASCIIEncoding))

Write-Host "[BUILD] Compiling x64 version.dll using MSVC..."
cmd /c "`"$batPath`""
if ($LASTEXITCODE -ne 0) {
    throw "MSVC build failed with exit code $LASTEXITCODE"
}

$info = Get-Item $OutDll
Write-Host "[OK] Built $($info.FullName) ($($info.Length) bytes)"
