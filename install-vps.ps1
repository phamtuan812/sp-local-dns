#Requires -RunAsAdministrator
param(
    [string]$RepoUrl = ""
)

$ErrorActionPreference = "Stop"
$ProgressPreference    = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Section($msg) { Write-Host ""; Write-Host "==== $msg ====" -ForegroundColor Cyan }
function Ok($msg)      { Write-Host "[ OK ] $msg" -ForegroundColor Green }
function Info($msg)    { Write-Host "[INFO] $msg" -ForegroundColor Yellow }
function Fail($msg)    { Write-Host "[FAIL] $msg" -ForegroundColor Red }

function Download-File($url, $out) {
    try {
        Import-Module BitsTransfer -ErrorAction Stop
        Start-BitsTransfer -Source $url -Destination $out -ErrorAction Stop
        return
    } catch {}
    try {
        (New-Object System.Net.WebClient).DownloadFile($url, $out)
        return
    } catch {}
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root      = "C:\sp-local-dns"

$IsWinServer = $false
try { $IsWinServer = (Get-CimInstance Win32_OperatingSystem).ProductType -ne 1 } catch {}

Section "Checking Winget"
$HasWinget = $null -ne (Get-Command winget -ErrorAction SilentlyContinue)
if (-not $HasWinget -and $IsWinServer) {
    Info "Windows Server detected -> skipping winget bootstrap, using direct downloads."
}

Section "Installing Node.js LTS"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    } else {
        $nodeMsi = "$env:TEMP\node.msi"
        Download-File "https://nodejs.org/dist/v20.18.1/node-v20.18.1-x64.msi" $nodeMsi
        Start-Process msiexec.exe -Wait -ArgumentList "/i `"$nodeMsi`" /qn /norestart"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Node installed."
} else { Ok "Node already installed." }

Section "Installing Python 3.12"
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements --silent
    } else {
        $pyExe = "$env:TEMP\python.exe"
        Download-File "https://www.python.org/ftp/python/3.12.7/python-3.12.7-amd64.exe" $pyExe
        Start-Process $pyExe -Wait -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Python installed."
} else { Ok "Python already installed." }

Section "Installing Tailscale"
if (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Tailscale.Tailscale --accept-package-agreements --accept-source-agreements --silent
    } else {
        $tsExe = "$env:TEMP\tailscale.exe"
        Download-File "https://pkgs.tailscale.com/stable/tailscale-setup-latest.exe" $tsExe
        Start-Process $tsExe -Wait -ArgumentList "/S"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Tailscale installed."
} else { Ok "Tailscale already installed." }

Section "Installing NSSM (service manager)"
$NssmDir = "C:\nssm"
$NssmExe = "$NssmDir\nssm.exe"
if (-not (Test-Path $NssmExe)) {
    $nssmZip = "$env:TEMP\nssm.zip"
    Download-File "https://nssm.cc/release/nssm-2.24.zip" $nssmZip
    Expand-Archive -Path $nssmZip -DestinationPath "$env:TEMP\nssm-ext" -Force
    New-Item -ItemType Directory -Force -Path $NssmDir | Out-Null
    Copy-Item "$env:TEMP\nssm-ext\nssm-2.24\win64\nssm.exe" $NssmExe -Force
    Ok "NSSM installed at $NssmExe"
} else { Ok "NSSM already present." }

Section "Deploying SP-Local-DNS to $Root"
if (Test-Path (Join-Path $ScriptDir "server.js")) {
    if ($ScriptDir.TrimEnd('\') -ne $Root.TrimEnd('\')) {
        New-Item -ItemType Directory -Force -Path $Root | Out-Null
        Copy-Item -Path "$ScriptDir\*" -Destination $Root -Recurse -Force -Exclude @("certs", "profiles", "config.json")
        Ok "Copied local project files to $Root"
    } else {
        Ok "Running in-place at $Root"
    }
} elseif ($RepoUrl) {
    if (-not (Test-Path $Root)) {
        git clone $RepoUrl $Root
        Ok "Cloned repo to $Root"
    } else {
        Push-Location $Root; git pull; Pop-Location
        Ok "Updated repo at $Root"
    }
} else {
    Fail "server.js not found beside installer and no -RepoUrl specified."
    exit 1
}

Section "Installing Python cryptography"
& python -m pip install --upgrade pip
& python -m pip install cryptography
Ok "Dependencies installed."

Section "Tailscale login"
$TsIp = ""
try { $TsIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
if ($TsIp) { $TsIp = $TsIp.Trim() }
if (-not $TsIp) {
    Info "Running 'tailscale up'. Authorize the printed URL on your local browser."
    & tailscale up --accept-dns=false --accept-routes
    Start-Sleep -Seconds 2
    try { $TsIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
    if ($TsIp) { $TsIp = $TsIp.Trim() }
}
if (-not $TsIp) { Fail "Could not get Tailscale IP."; exit 1 }
Ok "Tailscale IP: $TsIp"

Section "Writing config.json (UTF-8 no BOM)"
$examplePath = Join-Path $Root "config.example.json"
$cfgPath     = Join-Path $Root "config.json"
$raw = Get-Content $examplePath -Raw
$raw = $raw -replace '"bindIp":\s*"[^"]+"', "`"bindIp`": `"$TsIp`""
[System.IO.File]::WriteAllText($cfgPath, $raw, (New-Object System.Text.UTF8Encoding $false))
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
Ok "config.json written with bindIp=$TsIp"

Section "Firewall rules (Tailscale interface only)"
Get-NetFirewallRule -DisplayName "SP-Local-DNS-*" -EA SilentlyContinue | Remove-NetFirewallRule
$tsIf = (Get-NetAdapter | Where-Object { $_.InterfaceDescription -like "*Tailscale*" -or $_.Name -like "*Tailscale*" } | Select-Object -First 1).InterfaceAlias
if (-not $tsIf) { Fail "Tailscale network interface not found."; exit 1 }
foreach ($p in @(@{Port=$cfg.dnsPort;Proto="UDP";Name="UDP53"},
                 @{Port=$cfg.dnsPort;Proto="TCP";Name="TCP53"},
                 @{Port=$cfg.dotPort;Proto="TCP";Name="DoT853"},
                 @{Port=$cfg.httpsPort;Proto="TCP";Name="HTTPS"},
                 @{Port=$cfg.portalPort;Proto="TCP";Name="Portal"})) {
    New-NetFirewallRule -DisplayName "SP-Local-DNS-$($p.Name)" -Direction Inbound -Action Allow `
        -Protocol $p.Proto -LocalPort $p.Port -InterfaceAlias $tsIf | Out-Null
}
Ok "Firewall locked to Tailscale interface: $tsIf"

Section "Generating certs & iOS profiles"
Push-Location $Root
& python gen_certs.py
Pop-Location
Ok "Certs & profiles generated."

Section "Installing Windows Service (SpLocalDns)"
$svcName = "SpLocalDns"
$nodePath = (Get-Command node).Source

function Run-Nssm { param([string[]]$args)
    $joined = ($args | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
    cmd /c "`"$NssmExe`" $joined 1>nul 2>nul"
}

Run-Nssm @("stop",   $svcName)
Run-Nssm @("remove", $svcName, "confirm")
Run-Nssm @("install", $svcName, $nodePath, "$Root\server.js")
Run-Nssm @("set", $svcName, "AppDirectory",   $Root)
Run-Nssm @("set", $svcName, "Start",          "SERVICE_AUTO_START")
Run-Nssm @("set", $svcName, "AppStdout",      "$Root\service.log")
Run-Nssm @("set", $svcName, "AppStderr",      "$Root\service.err")
Run-Nssm @("set", $svcName, "AppRotateFiles", "1")
Run-Nssm @("set", $svcName, "AppRotateBytes", "10485760")
Run-Nssm @("start", $svcName)

Start-Sleep -Seconds 3
$svc = Get-Service $svcName -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq "Running") {
    Ok "Service $svcName is running."
} else {
    Fail "Service not running (status: $($svc.Status)). Check $Root\service.err"
    exit 1
}

Section "DONE"
Write-Host ""
Write-Host "Tailscale IP of this VPS : $TsIp" -ForegroundColor Green
Write-Host "Portal (via Tailscale)   : http://$TsIp`:$($cfg.portalPort)" -ForegroundColor Green
Write-Host "DNS to set on iPhone     : $TsIp" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps on iPhone:" -ForegroundColor Cyan
Write-Host "  1. Install Tailscale -> login same account -> toggle ON"
Write-Host "  2. Safari -> http://$TsIp`:$($cfg.portalPort) -> download Split-DoH + CA profile -> install -> trust Root CA"
Write-Host "  3. Force-close and reopen Spotify (or log out and back in)"
Write-Host ""
Write-Host "Logs: $Root\service.log  /  $Root\service.err"
Write-Host "Restart service: Restart-Service $svcName"
