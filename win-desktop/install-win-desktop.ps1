param(
    [switch]$MigrateFromStore,
    [switch]$NoMigrate,
    [switch]$Uninstall,
    [switch]$Rebuild,
    [switch]$DebugLog,
    [switch]$NoLaunch,
    [string]$ReleaseBaseUrl = "https://github.com/phamtuan812/sp-local-dns/releases/latest/download"
)

$ErrorActionPreference = "Stop"
$ProgressPreference    = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ScriptPath = $MyInvocation.MyCommand.Path
$WinDir     = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }
$SpotifyDir = Join-Path $env:APPDATA "Spotify"
$SpotifyExe = Join-Path $SpotifyDir "Spotify.exe"
$XpuiSpa    = Join-Path $SpotifyDir "Apps\xpui.spa"
$AutoMigrate = (-not $NoMigrate.IsPresent)

function Section($m) { Write-Host ""; Write-Host "==== $m ====" -ForegroundColor Cyan }
function Ok($m)      { Write-Host "[ OK ] $m" -ForegroundColor Green }
function Info($m)    { Write-Host "[INFO] $m" -ForegroundColor Yellow }
function Fail($m)    { Write-Host "[FAIL] $m" -ForegroundColor Red }

function Download-File([string]$Url, [string]$OutPath) {
    try {
        (New-Object System.Net.WebClient).DownloadFile($Url, $OutPath)
        return
    } catch {}
    Invoke-WebRequest -Uri $Url -OutFile $OutPath -UseBasicParsing
}

function Stop-Spotify {
    $procs = Get-Process -Name "Spotify" -ErrorAction SilentlyContinue
    if ($procs) {
        Info "Stopping Spotify ($($procs.Count) processes)..."
        $procs | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }
}

function Update-SpotifyEntryPoints([string]$TargetPath) {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcutPaths = @(
        (Join-Path ([Environment]::GetFolderPath("Desktop")) "Spotify.lnk"),
        (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Spotify.lnk"),
        (Join-Path $env:APPDATA "Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\Spotify.lnk")
    )
    foreach ($lnkPath in $shortcutPaths) {
        if (Test-Path $lnkPath) {
            try {
                $sc = $wsh.CreateShortcut($lnkPath)
                $sc.TargetPath = $TargetPath
                $sc.WorkingDirectory = $SpotifyDir
                $sc.IconLocation = "$SpotifyExe,0"
                $sc.Save()
                Ok "Updated shortcut -> $lnkPath"
            } catch {
                Info "Could not update shortcut $lnkPath : $($_.Exception.Message)"
            }
        }
    }

    # Register HKCU spotify: URI protocol handler (overrides HKLM without requiring Admin)
    $uriKey = "HKCU:\Software\Classes\spotify\shell\open\command"
    try {
        if ($TargetPath -ieq $SpotifyExe) {
            if (Test-Path "HKCU:\Software\Classes\spotify") {
                Remove-Item "HKCU:\Software\Classes\spotify" -Recurse -Force -ErrorAction SilentlyContinue
                Ok "Restored default spotify: URI handler"
            }
        } else {
            New-Item -Path $uriKey -Force | Out-Null
            $newUri = "`"$TargetPath`" --protocol-uri=`"%1`""
            Set-ItemProperty -Path $uriKey -Name "(default)" -Value $newUri
            Ok "Registered HKCU spotify: URI handler -> $TargetPath"
        }
    } catch {
        Info "Could not update spotify: URI handler: $($_.Exception.Message)"
    }

    # Update Windows Autostart entry (HKCU\...\Run\Spotify) so boot startup also loads sp_shield.dll
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    if (Test-Path $runKey) {
        try {
            $curRun = (Get-ItemProperty $runKey -Name "Spotify" -ErrorAction SilentlyContinue).Spotify
            if ($curRun -and ($curRun -match 'Spotify\.exe|sp_launcher\.exe')) {
                $newRun = $curRun -replace '"[^"]*(?:Spotify\.exe|sp_launcher\.exe)"', "`"$TargetPath`""
                Set-ItemProperty -Path $runKey -Name "Spotify" -Value $newRun
                Ok "Updated Windows Startup entry -> $TargetPath"
            }
        } catch {
            Info "Could not update Startup entry: $($_.Exception.Message)"
        }
    }
}

function Set-SpotifyUpdateBlock([bool]$Enable) {
    $updPath = Join-Path $env:LOCALAPPDATA "Spotify\Update"
    $user = $env:USERNAME
    if ($Enable) {
        try {
            if (Test-Path $updPath) {
                cmd /c "icacls `"$updPath`" /remove:d `"$user`" /T /C 1>nul 2>nul"
                Remove-Item $updPath -Recurse -Force -ErrorAction SilentlyContinue
            }
            New-Item -ItemType Directory -Force -Path $updPath | Out-Null
            # Deny Write + Delete on empty Update directory so Spotify cannot drop or replace installers
            cmd /c "icacls `"$updPath`" /deny `"${user}:(OI)(CI)(W,D,DC)`" 1>nul 2>nul"
            Ok "Locked auto-updater directory via ACL ($updPath)"
        } catch {
            Info "Could not lock Update directory: $($_.Exception.Message)"
        }
    } else {
        try {
            if (Test-Path $updPath) {
                cmd /c "icacls `"$updPath`" /remove:d `"$user`" /T /C 1>nul 2>nul"
                Remove-Item $updPath -Recurse -Force -ErrorAction SilentlyContinue
                Ok "Unlocked auto-updater directory ($updPath)"
            }
        } catch {}
    }
}

$DefaultConfigIni = @"
# SP-Local-DNS Windows Desktop Shield (Win32 Spotify)
[shield]
block_ads=1
block_telemetry=1
block_updates=1
debug=0
# Comma-separated extra URL substrings to block (optional)
extra_block=
"@

$ShieldCss = @'
/* sp-win-shield-v1 */
[data-testid="upgrade-button"],
[data-testid="hpto-parent-container"],
[data-testid="ad-slot-container"],
[data-testid="billboard-ad"],
[data-testid="leaderboard-ad"],
[data-testid="in-stream-ad"],
[data-testid="sponsored-playlist-banner"],
button[title*="Upgrade to Premium"],
button[aria-label*="Upgrade to Premium"],
a[href*="/premium/"],
.main-leaderboardComponent-container,
.main-home-homeHeader [data-testid="hpto-parent-container"],
.desktoproutes-homepage-takeover-ad-hptoComponent-parentContainer,
.SponsorSlot,
.sponsor-slot {
  display: none !important;
  visibility: hidden !important;
  height: 0 !important;
  min-height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  pointer-events: none !important;
}
'@

$ShieldJs = @'
/* sp-win-shield-v1 */
(function () {
  "use strict";
  if (window.__SP_WIN_SHIELD__) return;
  window.__SP_WIN_SHIELD__ = true;

  const BLOCK_RE = /(?:\/ads\/|\/ad-logic\/|\/ad-on-app-open|\/ad-manager\/|\/capping-api\/|\/ondemand-selector\/|\/dac\/view\/|\/sponsoredplaylist|\/premium-marketing\/|\/trials-facade\/|\/pendragon\/.*FetchMessage|\/esperanto\/.*(?:ad|slot)|ads-fa\.spotify\.com|adeventtracker\.spotify\.com|doubleclick\.net|googlesyndication\.com|pagead2\.|sp:\/\/ads\/)/i;
  const CAP_RE = /\/device-capabilities\/v1\/capabilities(?:\?|$)/i;

  function toUrl(input) {
    try {
      if (typeof input === "string") return input;
      if (input && typeof input.url === "string") return input.url;
    } catch {}
    return "";
  }

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      const url = toUrl(input);
      if (BLOCK_RE.test(url)) {
        const body = /trials-facade/i.test(url) ? '{"result":"NOT_ELIGIBLE"}' : "{}";
        return Promise.resolve(
          new Response(body, { status: 200, headers: { "content-type": "application/json" } })
        );
      }
      const p = origFetch.apply(this, arguments);
      if (CAP_RE.test(url)) {
        return p.then(async (res) => {
          try {
            const clone = res.clone();
            const obj = await clone.json();
            if (obj && typeof obj === "object") {
              obj.effective_license = "premium";
              return new Response(JSON.stringify(obj), {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
              });
            }
          } catch {}
          return res;
        });
      }
      return p;
    };
  }

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__spWinBlocked = BLOCK_RE.test(String(url || ""));
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__spWinBlocked) {
      try {
        Object.defineProperty(this, "readyState", { value: 4, configurable: true });
        Object.defineProperty(this, "status", { value: 200, configurable: true });
        Object.defineProperty(this, "responseText", { value: "", configurable: true });
        if (typeof this.onreadystatechange === "function") this.onreadystatechange();
        if (typeof this.onload === "function") this.onload();
      } catch {}
      return;
    }
    return origSend.apply(this, arguments);
  };

  const OrigWS = window.WebSocket;
  if (typeof OrigWS === "function") {
    window.WebSocket = function (url, protocols) {
      const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      const origAdd = ws.addEventListener.bind(ws);
      ws.addEventListener = function (type, listener, opts) {
        if (type === "message" && typeof listener === "function") {
          const wrapped = function (ev) {
            if (typeof ev.data === "string" && /"uri"\s*:\s*"(?:hm:\/\/ads|spotify:ad:)/i.test(ev.data)) {
              return;
            }
            return listener.call(this, ev);
          };
          return origAdd(type, wrapped, opts);
        }
        return origAdd(type, listener, opts);
      };
      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    Object.assign(window.WebSocket, OrigWS);
  }

  const AD_HINT_RE = /\badvertisement\b|quảng cáo/i;
  setInterval(() => {
    try {
      const title = document.title || "";
      const isAd = AD_HINT_RE.test(title);
      document.querySelectorAll("audio, video").forEach((el) => {
        if (isAd) {
          if (!el.__spPrevMuted) {
            el.__spPrevMuted = true;
            el.__spOrigVol = el.volume;
          }
          el.muted = true;
          if (Number.isFinite(el.duration) && el.duration > 1 && el.currentTime < el.duration - 0.3) {
            el.currentTime = el.duration - 0.1;
          }
        } else if (el.__spPrevMuted) {
          el.__spPrevMuted = false;
          el.muted = false;
          if (typeof el.__spOrigVol === "number") el.volume = el.__spOrigVol;
        }
      });
    } catch {}
  }, 600);
})();
'@

function Patch-XpuiSpaDotNet([string]$SpaPath) {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    $bakPath = "$SpaPath.bak"
    if (-not (Test-Path $bakPath)) {
        Copy-Item $SpaPath $bakPath -Force
        Ok "Saved original backup -> $bakPath"
    } else {
        Info "Using existing backup -> $bakPath"
    }

    $tmpPath = "$SpaPath.tmp"
    if (Test-Path $tmpPath) { Remove-Item $tmpPath -Force }

    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    $patterns = @(
        @{ Re = '(setAdsEnabled\s*:\s*([A-Za-z_$][\w$]*)\s*=>\s*\{\s*\2\.adsEnabled\s*=\s*)!0'; Rep = '${1}!1' },
        @{ Re = '(initialState\s*:\s*\{[^}]*?)isPremium\s*:\s*(?:!1|false)\b'; Rep = '${1}isPremium:!0' },
        @{ Re = '(setPremium\s*:\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*=>\s*\{\s*\2\.isPremium\s*=\s*)[^}]+(\})'; Rep = '${1}!0${3}' },
        @{ Re = '(setHptoHidden\s*:\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*=>\s*\{\s*\2\.isHptoHidden\s*=\s*)[^}]+(\})'; Rep = '${1}!0${3}' },
        @{ Re = 'adsEnabled\s*:\s*(?:!0|true)\b'; Rep = 'adsEnabled:!1' },
        @{ Re = 'isHptoHidden\s*:\s*(?:!1|false)\b'; Rep = 'isHptoHidden:!0' },
        @{ Re = '(enablePodcastCreatorSponsorships["'']?\s*,\s*default\s*:\s*)(?:!0|true)\b'; Rep = '${1}!1' },
        @{ Re = '\(0,[A-Za-z_$][\w$]*\.\$3\)\("catalogue"\)'; Rep = '"premium"' },
        @{ Re = '(u\s*:\s*([A-Za-z_$][\w$]*)\s*=>\s*)\2\.ads\.root\.isPremium\b'; Rep = '${1}!0' },
        @{ Re = '(name\s*:\s*"hideUpgradeCTA"[^}]{0,120}?default\s*:\s*)(?:!1|false)\b'; Rep = '${1}!0' },
        @{ Re = '(adsCoreConnector\.getSlot\([^)]+\);await\s+[A-Za-z_$][\w$]*\()([A-Za-z_$][\w$]*\?\.availableAds\?\?\[\])(\))'; Rep = '${1}[]${3}' }
    )

    $jsRewrites = 0
    $patchedHtml = $false

    $zin = [System.IO.Compression.ZipFile]::OpenRead($bakPath)
    $zout = [System.IO.Compression.ZipFile]::Open($tmpPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($entry in $zin.Entries) {
            $name = $entry.FullName
            if ($name -eq "sp-win-shield.css" -or $name -eq "sp-win-shield.js") { continue }

            $outEntry = $zout.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
            $inStream = $entry.Open()
            $outStream = $outEntry.Open()
            try {
                if ($name -eq "index.html") {
                    $sr = New-Object System.IO.StreamReader($inStream, $utf8NoBom)
                    $html = $sr.ReadToEnd()
                    $sr.Dispose()
                    $inject = '<link href="/sp-win-shield.css" rel="stylesheet"><script src="/sp-win-shield.js"></script>'
                    if ($html.Contains("</head>") -and -not $html.Contains("sp-win-shield.js")) {
                        $html = $html.Replace("</head>", $inject + "</head>")
                        $patchedHtml = $true
                    }
                    $bytes = $utf8NoBom.GetBytes($html)
                    $outStream.Write($bytes, 0, $bytes.Length)
                } elseif ($name.EndsWith(".js")) {
                    $sr = New-Object System.IO.StreamReader($inStream, $utf8NoBom)
                    $txt = $sr.ReadToEnd()
                    $sr.Dispose()
                    if ($txt.IndexOf("adsEnabled") -ge 0 -or $txt.IndexOf("isHptoHidden") -ge 0 -or
                        $txt.IndexOf("isPremium") -ge 0 -or $txt.IndexOf("catalogue") -ge 0 -or
                        $txt.IndexOf("enablePodcastCreatorSponsorships") -ge 0 -or
                        $txt.IndexOf("hideUpgradeCTA") -ge 0 -or $txt.IndexOf("adsCoreConnector") -ge 0) {
                        foreach ($p in $patterns) {
                            $matchesCount = [regex]::Matches($txt, $p.Re).Count
                            if ($matchesCount -gt 0) {
                                $txt = [regex]::Replace($txt, $p.Re, $p.Rep)
                                $jsRewrites += $matchesCount
                            }
                        }
                    }
                    $bytes = $utf8NoBom.GetBytes($txt)
                    $outStream.Write($bytes, 0, $bytes.Length)
                } else {
                    $inStream.CopyTo($outStream)
                }
            } finally {
                $inStream.Dispose()
                $outStream.Dispose()
            }
        }

        foreach ($extra in @(
            @{ Name = "sp-win-shield.css"; Content = $ShieldCss },
            @{ Name = "sp-win-shield.js";  Content = $ShieldJs }
        )) {
            $e = $zout.CreateEntry($extra.Name, [System.IO.Compression.CompressionLevel]::Optimal)
            $s = $e.Open()
            try {
                $b = $utf8NoBom.GetBytes($extra.Content)
                $s.Write($b, 0, $b.Length)
            } finally {
                $s.Dispose()
            }
        }
    } finally {
        $zin.Dispose()
        $zout.Dispose()
    }

    Move-Item $tmpPath $SpaPath -Force
    Ok "Patched $SpaPath (index.html=$patchedHtml, js_rewrites=$jsRewrites, injected sp-win-shield.js/css)"
}

function Restore-XpuiSpa([string]$SpaPath) {
    $bakPath = "$SpaPath.bak"
    if (Test-Path $bakPath) {
        Copy-Item $bakPath $SpaPath -Force
        Ok "Restored $SpaPath from $bakPath"
    } else {
        Info "No backup found at $bakPath"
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
    Set-SpotifyUpdateBlock $false
    if (Test-Path $SpotifyExe) { Update-SpotifyEntryPoints $SpotifyExe }
    if (Test-Path $XpuiSpa)    { Restore-XpuiSpa $XpuiSpa }
    if (-not $NoLaunch -and (Test-Path $SpotifyExe)) {
        Start-Process -FilePath $SpotifyExe -WorkingDirectory $SpotifyDir
    }
    Ok "Uninstall complete."
    exit 0
}

Section "Checking Spotify installation"
$uwp = Get-AppxPackage -Name "*Spotify*" -ErrorAction SilentlyContinue
if (-not (Test-Path $SpotifyExe)) {
    if ($uwp) {
        if (-not ($MigrateFromStore -or $AutoMigrate)) {
            Fail "Detected Microsoft Store (UWP) Spotify ($($uwp.Version)). Re-run with -MigrateFromStore."
            exit 1
        }
        Stop-Spotify
        Info "Removing Microsoft Store Spotify ($($uwp.Name))..."
        $uwp | Remove-AppxPackage
        Ok "Removed Store Spotify."
    } else {
        Info "Spotify Win32 not found -> downloading official SpotifySetup.exe..."
    }

    $setupExe = Join-Path $env:TEMP "SpotifySetup.exe"
    Download-File "https://download.scdn.co/SpotifySetup.exe" $setupExe
    Info "Installing official Win32 Spotify to $SpotifyDir ..."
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

$ver = (Get-Item $SpotifyExe).VersionInfo.FileVersion
Ok "Found Win32 Spotify $ver at $SpotifyDir"

Section "Preparing native x64 sp_shield.dll + sp_launcher.exe"
$LocalDll  = if ($WinDir) { Join-Path $WinDir "native\sp_shield.dll" } else { "" }
$LocalExe  = if ($WinDir) { Join-Path $WinDir "native\sp_launcher.exe" } else { "" }
$BuildPs1  = if ($WinDir) { Join-Path $WinDir "build_dll.ps1" } else { "" }
$StageDir  = Join-Path $env:TEMP "sp-win-shield-stage"
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

$DllToUse = ""
$ExeToUse = ""

if ($Rebuild -and $BuildPs1 -and (Test-Path $BuildPs1)) {
    & $BuildPs1
    $DllToUse = $LocalDll
    $ExeToUse = $LocalExe
} elseif ($LocalDll -and $LocalExe -and (Test-Path $LocalDll) -and (Test-Path $LocalExe)) {
    Ok "Using local prebuilt binaries in $WinDir\native"
    $DllToUse = $LocalDll
    $ExeToUse = $LocalExe
} else {
    $dlDll = Join-Path $StageDir "sp_shield.dll"
    $dlExe = Join-Path $StageDir "sp_launcher.exe"
    $downloaded = $false
    try {
        Info "Downloading prebuilt x64 binaries from GitHub Release (no Visual Studio needed)..."
        Download-File "$ReleaseBaseUrl/sp_shield.dll"   $dlDll
        Download-File "$ReleaseBaseUrl/sp_launcher.exe" $dlExe
        if ((Test-Path $dlDll) -and (Get-Item $dlDll).Length -gt 10000 -and
            (Test-Path $dlExe) -and (Get-Item $dlExe).Length -gt 10000) {
            $DllToUse = $dlDll
            $ExeToUse = $dlExe
            $downloaded = $true
            Ok "Downloaded sp_shield.dll + sp_launcher.exe from GitHub Release."
        }
    } catch {
        Info "GitHub Release download failed ($($_.Exception.Message)); trying local MSVC build..."
    }

    if (-not $downloaded) {
        if ($BuildPs1 -and (Test-Path $BuildPs1)) {
            & $BuildPs1
            $DllToUse = $LocalDll
            $ExeToUse = $LocalExe
        } else {
            Fail "Could not download prebuilt binaries from $ReleaseBaseUrl and no local MSVC build script found."
            exit 1
        }
    }
}

Section "Deploying sp_shield.dll + sp_launcher.exe + config + XPUI patch"
Stop-Spotify

$origElf = Join-Path $SpotifyDir "chrome_elf_orig.dll"
if (Test-Path $origElf) {
    Move-Item $origElf (Join-Path $SpotifyDir "chrome_elf.dll") -Force
}
foreach ($old in @("version.dll", "dpapi.dll")) {
    $oldPath = Join-Path $SpotifyDir $old
    if (Test-Path $oldPath) { Remove-Item $oldPath -Force }
}

Copy-Item $DllToUse (Join-Path $SpotifyDir "sp_shield.dll") -Force
Copy-Item $ExeToUse (Join-Path $SpotifyDir "sp_launcher.exe") -Force

$CfgSrc = if ($WinDir) { Join-Path $WinDir "sp-win-config.ini" } else { "" }
$cfgText = if ($CfgSrc -and (Test-Path $CfgSrc)) { Get-Content $CfgSrc -Raw } else { $DefaultConfigIni }
if ($DebugLog) {
    $cfgText = $cfgText -replace 'debug=0', 'debug=1'
}
[System.IO.File]::WriteAllText((Join-Path $SpotifyDir "sp-win-config.ini"), $cfgText, (New-Object System.Text.UTF8Encoding $false))
Remove-Item (Join-Path $SpotifyDir "sp-win-shield.log") -Force -ErrorAction SilentlyContinue
Ok "Deployed sp_shield.dll + sp_launcher.exe + sp-win-config.ini to $SpotifyDir"

Update-SpotifyEntryPoints (Join-Path $SpotifyDir "sp_launcher.exe")
Set-SpotifyUpdateBlock $true

if (Test-Path $XpuiSpa) {
    Patch-XpuiSpaDotNet $XpuiSpa
} else {
    Info "xpui.spa not found at $XpuiSpa (skipped UI patch)."
}

if (-not $NoLaunch) {
    Section "Launching Spotify via sp_launcher.exe"
    Start-Process -FilePath (Join-Path $SpotifyDir "sp_launcher.exe") -WorkingDirectory $SpotifyDir
    Ok "DONE! Spotify Desktop is running with SP-Local-DNS Shield."
    Write-Host "Next time, just click the normal Spotify icon on Desktop / Start Menu." -ForegroundColor Cyan
}
