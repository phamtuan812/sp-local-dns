param(
    [switch]$RegenCerts,
    [switch]$AddFirewall,
    [switch]$RemoveFirewall,
    [switch]$VerboseLog
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$cfgPath = Join-Path $Root "config.json"
if (-not (Test-Path $cfgPath)) {
    $examplePath = Join-Path $Root "config.example.json"
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.InterfaceAlias -notlike '*Loopback*' } |
        Select-Object -First 1 -ExpandProperty IPAddress)
    $rawCfg = Get-Content $examplePath -Raw
    if ($lanIp) {
        $rawCfg = $rawCfg -replace '"bindIp":\s*"[^"]+"', "`"bindIp`": `"$lanIp`""
        Write-Host "[INIT] Created config.json with detected LAN IP: $lanIp"
    } else {
        Write-Host "[INIT] Created config.json from config.example.json - update bindIp to your LAN IP."
    }
    [System.IO.File]::WriteAllText($cfgPath, $rawCfg, (New-Object System.Text.UTF8Encoding $false))
}

$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json

if ($RemoveFirewall) {
    Get-NetFirewallRule -DisplayName "SP-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Write-Host "[FW] Removed SP-Local-DNS-* firewall rules."
    exit 0
}

if ($AddFirewall) {
    Get-NetFirewallRule -DisplayName "SP-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    $hasPublic = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' }).Count -gt 0
    $fwProfile = if ($hasPublic) { "Private,Public" } else { "Private" }
    New-NetFirewallRule -DisplayName "SP-Local-DNS-UDP53"  -Direction Inbound -Action Allow -Protocol UDP -LocalPort $cfg.dnsPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "SP-Local-DNS-TCP53"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dnsPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "SP-Local-DNS-DoT853" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dotPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "SP-Local-DNS-HTTPS"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.httpsPort  -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "SP-Local-DNS-Portal" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.portalPort -Profile $fwProfile | Out-Null
    Write-Host "[FW] Added inbound rules ($fwProfile) for ports $($cfg.dnsPort), $($cfg.dotPort), $($cfg.httpsPort), $($cfg.portalPort)."
}

if ($RegenCerts -or -not (Test-Path (Join-Path $Root "certs\server.crt"))) {
    Write-Host "[INIT] Generating isolated certs & iOS .mobileconfig profiles..."
    python (Join-Path $Root "gen_certs.py")
}

if ($VerboseLog) {
    $env:LOG_ALL = "1"
    Write-Host "[LOG] Verbose logging enabled (all DNS + TLS + HTTP + Protobuf)"
}

Write-Host "[RUN] Starting SP-Local-DNS server..."
node (Join-Path $Root "server.js")
