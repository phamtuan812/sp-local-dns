#Requires -RunAsAdministrator
param(
    [switch]$Public,
    [string]$PublicIp = "",
    [string]$RepoUrl = "https://github.com/phamtuan812/sp-local-dns.git"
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

Section "Installing Git"
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements --silent
    } else {
        $gitExe = "$env:TEMP\git.exe"
        Download-File "https://github.com/git-for-windows/git/releases/download/v2.47.1.windows.1/Git-2.47.1-64-bit.exe" $gitExe
        Start-Process $gitExe -Wait -ArgumentList "/VERYSILENT /NORESTART"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Git installed."
} else { Ok "Git already installed." }

Section "Installing Tailscale"
if ($Public -or $PublicIp) {
    Info "PUBLIC mode requested -> skipping Tailscale installation."
} elseif (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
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

Section "Resolving target IP & Writing config.json (UTF-8 no BOM)"
$TargetIp   = ""
$BindTarget = "0.0.0.0"

if ($Public -or $PublicIp) {
    if ($PublicIp) {
        $TargetIp = $PublicIp.Trim()
    } else {
        foreach ($u in @("https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com")) {
            try {
                $cand = (Invoke-RestMethod -Uri $u -TimeoutSec 6).ToString().Trim()
                if ($cand -match '^\d{1,3}(\.\d{1,3}){3}$') { $TargetIp = $cand; break }
            } catch {}
        }
    }
    if (-not $TargetIp) { Fail "Could not auto-detect public IPv4. Re-run with -PublicIp <IP>."; exit 1 }
    Ok "Public IP: $TargetIp (bindIp=0.0.0.0, Wi-Fi + 4G/5G enabled)"
} else {
    try { $TargetIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
    if ($TargetIp) { $TargetIp = $TargetIp.Trim() }
    if (-not $TargetIp) {
        Info "Running 'tailscale up'. Authorize the printed URL on your local browser."
        & tailscale up --accept-dns=false --accept-routes
        Start-Sleep -Seconds 2
        try { $TargetIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
        if ($TargetIp) { $TargetIp = $TargetIp.Trim() }
    }
    if (-not $TargetIp) { Fail "Could not get Tailscale IP."; exit 1 }
    $BindTarget = $TargetIp
    Ok "Tailscale IP: $TargetIp"
}

$examplePath = Join-Path $Root "config.example.json"
$cfgPath     = Join-Path $Root "config.json"
$cfgObj = Get-Content $examplePath -Raw | ConvertFrom-Json
$cfgObj.bindIp = $BindTarget
$cfgObj.publicIp = $TargetIp
$cfgObj.allowCellular = $true
$cfgObj.allowPublicRecursiveDns = $false
$raw = $cfgObj | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($cfgPath, $raw, (New-Object System.Text.UTF8Encoding $false))
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
Ok "config.json written (bindIp=$BindTarget, publicIp=$TargetIp)"

Section "Firewall rules"
Get-NetFirewallRule -DisplayName "SP-Local-DNS-*" -EA SilentlyContinue | Remove-NetFirewallRule
$ports = @(
    @{Port=$cfg.dnsPort;Proto="UDP";Name="UDP53"},
    @{Port=$cfg.dnsPort;Proto="TCP";Name="TCP53"},
    @{Port=$cfg.dotPort;Proto="TCP";Name="DoT853"},
    @{Port=$cfg.httpsPort;Proto="TCP";Name="HTTPS"},
    @{Port=$cfg.portalPort;Proto="TCP";Name="Portal"}
)
if ($Public -or $PublicIp) {
    foreach ($p in $ports) {
        New-NetFirewallRule -DisplayName "SP-Local-DNS-$($p.Name)" -Direction Inbound -Action Allow `
            -Protocol $p.Proto -LocalPort $p.Port -Profile Any | Out-Null
    }
    Ok "Firewall opened on Profile=Any (Public + Private). Open TCP $($cfg.httpsPort)/$($cfg.dotPort)/$($cfg.portalPort) & UDP $($cfg.dnsPort) in your cloud Security Group too."
} else {
    $tsIf = (Get-NetAdapter | Where-Object { $_.InterfaceDescription -like "*Tailscale*" -or $_.Name -like "*Tailscale*" } | Select-Object -First 1).InterfaceAlias
    if (-not $tsIf) { Fail "Tailscale network interface not found."; exit 1 }
    foreach ($p in $ports) {
        New-NetFirewallRule -DisplayName "SP-Local-DNS-$($p.Name)" -Direction Inbound -Action Allow `
            -Protocol $p.Proto -LocalPort $p.Port -InterfaceAlias $tsIf | Out-Null
    }
    Ok "Firewall locked to Tailscale interface: $tsIf"
}

Section "Generating certs & iOS profiles"
Push-Location $Root
& python gen_certs.py
Pop-Location
Ok "Certs & profiles generated."

Section "Installing Windows Service (SpLocalDns)"
$svcName = "SpLocalDns"
$nodePath = (Get-Command node).Source

function Run-Nssm {
    param(
        [string[]]$NssmArgs,
        [switch]$IgnoreError
    )
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & $NssmExe @NssmArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $msg = (($output | ForEach-Object { $_.ToString() }) -join " ").Trim()
    if (-not $IgnoreError -and $code -ne 0) {
        Fail "NSSM failed (exit=$code): nssm $($NssmArgs -join ' ') -> $msg"
        exit 1
    }
    return [pscustomobject]@{ Code = $code; Output = $msg }
}

if (-not (Test-Path $NssmExe)) {
    Fail "NSSM executable missing at $NssmExe"
    exit 1
}

Run-Nssm -NssmArgs @("stop",   $svcName) -IgnoreError | Out-Null
Run-Nssm -NssmArgs @("remove", $svcName, "confirm") -IgnoreError | Out-Null
for ($i = 0; $i -lt 10; $i++) {
    if (-not (Get-Service $svcName -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
}

Remove-Item "$Root\service.err" -Force -ErrorAction SilentlyContinue

Run-Nssm -NssmArgs @("install", $svcName, $nodePath, "$Root\server.js") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppDirectory",   $Root) | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "Start",          "SERVICE_AUTO_START") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppStdout",      "$Root\service.log") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppStderr",      "$Root\service.err") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppRotateFiles", "1") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppRotateBytes", "10485760") | Out-Null
$startRes = Run-Nssm -NssmArgs @("start", $svcName) -IgnoreError

Start-Sleep -Seconds 3
$svc = Get-Service $svcName -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq "Running") {
    Ok "Service $svcName is running."
} else {
    $st = if ($svc) { $svc.Status } else { "NOT_INSTALLED" }
    Fail "Service not running (status: $st). Check $Root\service.err"
    if ($startRes.Code -ne 0 -and $startRes.Output) {
        Write-Host "--- nssm start (exit=$($startRes.Code)) ---" -ForegroundColor Yellow
        Write-Host $startRes.Output
    }
    if (Test-Path "$Root\service.err") {
        Write-Host "--- service.err ---" -ForegroundColor Yellow
        Get-Content "$Root\service.err" -Tail 30
    }
    if (Test-Path "$Root\service.log") {
        Write-Host "--- service.log ---" -ForegroundColor Yellow
        Get-Content "$Root\service.log" -Tail 20
    }
    Write-Host "--- Port occupancy check ---" -ForegroundColor Yellow
    foreach ($portNum in @($cfg.dnsPort, $cfg.dotPort, $cfg.httpsPort, $cfg.portalPort)) {
        $tcpHolders = Get-NetTCPConnection -LocalPort $portNum -State Listen -ErrorAction SilentlyContinue
        foreach ($h in $tcpHolders) {
            $proc = Get-Process -Id $h.OwningProcess -ErrorAction SilentlyContinue
            Write-Host "  TCP :$portNum -> PID=$($h.OwningProcess) ($($proc.ProcessName)) [$($h.LocalAddress)]"
        }
    }
    exit 1
}

Section "DONE"
Write-Host ""
Write-Host "Server Advertise IP      : $TargetIp" -ForegroundColor Green
Write-Host "Portal URL               : http://$TargetIp`:$($cfg.portalPort)" -ForegroundColor Green
Write-Host "DNS to set (if manual)   : $TargetIp" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps on iPhone:" -ForegroundColor Cyan
if ($Public -or $PublicIp) {
    Write-Host "  1. Safari -> http://$TargetIp`:$($cfg.portalPort) -> download Split-DoH + Root CA (Wi-Fi + 4G/5G)"
    Write-Host "  2. Settings -> General -> VPN & Device Management -> install profile"
    Write-Host "  3. Settings -> General -> About -> Certificate Trust Settings -> trust SP-Local-DNS Root CA"
    Write-Host "  4. Force-close and reopen Spotify (works on both Wi-Fi and 4G/5G without Tailscale)"
} else {
    Write-Host "  1. Install Tailscale -> login same account -> toggle ON"
    Write-Host "  2. Safari -> http://$TargetIp`:$($cfg.portalPort) -> download Split-DoH + CA profile -> install -> trust Root CA"
    Write-Host "  3. Force-close and reopen Spotify (or log out and back in)"
}
Write-Host ""
Write-Host "Logs: $Root\service.log  /  $Root\service.err"
Write-Host "Restart service: Restart-Service $svcName"
