#!/usr/bin/env python3
r"""
SP-Local-DNS Windows Desktop XPUI Patcher
Patches %APPDATA%\Spotify\Apps\xpui.spa safely (auto-backups xpui.spa.bak):
  1. Injects sp-win-shield.css (hides upgrade buttons, HPTO, billboard, ad slots).
  2. Injects sp-win-shield.js (blocks in-renderer ad/upsell fetch/XHR/WS + audio ad mute/skip fallback).
  3. Locks adsEnabled=false & isHptoHidden=true inside xpui JS bundles.
"""
import argparse
import os
import re
import shutil
import sys
import zipfile
from pathlib import Path

SHIELD_MARKER = "/* sp-win-shield-v1 */"

SHIELD_CSS = """/* sp-win-shield-v1 */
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
"""

SHIELD_JS = r"""/* sp-win-shield-v1 */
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

  // 1. Filter fetch() inside CEF renderer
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

  // 2. Filter XMLHttpRequest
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

  // 3. Filter Dealer WebSocket ad pushes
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

  // 4. Fallback: auto-mute if an ad track slips into DOM media elements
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
"""


def default_spa_path() -> Path:
    appdata = os.environ.get("APPDATA", "")
    return Path(appdata) / "Spotify" / "Apps" / "xpui.spa"


def patch_js_text(name: str, text: str) -> tuple[str, int]:
    changes = 0

    # 1. Lock Redux ads root slice: adsEnabled=false, isPremium=true, isHptoHidden=true
    replacements = [
        (r'(setAdsEnabled\s*:\s*([A-Za-z_$][\w$]*)\s*=>\s*\{\s*\2\.adsEnabled\s*=\s*)!0', r'\1!1'),
        (r'(initialState\s*:\s*\{[^}]*?)isPremium\s*:\s*(?:!1|false)\b', r'\1isPremium:!0'),
        (r'(setPremium\s*:\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*=>\s*\{\s*\2\.isPremium\s*=\s*)[^}]+(\})', r'\1!0\3'),
        (r'(setHptoHidden\s*:\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*[A-Za-z_$][\w$]*\s*\)\s*=>\s*\{\s*\2\.isHptoHidden\s*=\s*)[^}]+(\})', r'\1!0\3'),
        (r'adsEnabled\s*:\s*(?:!0|true)\b', 'adsEnabled:!1'),
        (r'isHptoHidden\s*:\s*(?:!1|false)\b', 'isHptoHidden:!0'),
        (r'(enablePodcastCreatorSponsorships["\']?\s*,\s*default\s*:\s*)(?:!0|true)\b', r'\1!1'),
        # 2. Force client-side ProductState("catalogue") checks -> "premium", isPremium selector -> !0,
        #    native hideUpgradeCTA flag -> !0, and neutralize stream adSlot injection
        (r'\(0,[A-Za-z_$][\w$]*\.\$3\)\("catalogue"\)', '"premium"'),
        (r'(u\s*:\s*([A-Za-z_$][\w$]*)\s*=>\s*)\2\.ads\.root\.isPremium\b', r'\1!0'),
        (r'(name\s*:\s*"hideUpgradeCTA"[^}]{0,120}?default\s*:\s*)(?:!1|false)\b', r'\1!0'),
        (r'(adsCoreConnector\.getSlot\([^)]+\);await\s+[A-Za-z_$][\w$]*\()([A-Za-z_$][\w$]*\?\.availableAds\?\?\[\])(\))', r'\1[]\3'),
    ]
    for pat, rep in replacements:
        new_text, n = re.subn(pat, rep, text)
        if n:
            text = new_text
            changes += n

    return text, changes


def patch_spa(spa_path: Path) -> None:
    if not spa_path.exists():
        raise SystemExit(f"[FAIL] xpui.spa not found: {spa_path}")

    bak_path = spa_path.with_suffix(".spa.bak")
    if not bak_path.exists():
        shutil.copy2(spa_path, bak_path)
        print(f"[BACKUP] Saved original -> {bak_path}")
    else:
        print(f"[BACKUP] Using existing backup -> {bak_path}")

    # Always patch cleanly from the original backup so re-runs are 100% idempotent
    tmp_path = spa_path.with_suffix(".spa.tmp")
    total_js_patches = 0
    patched_html = False

    with zipfile.ZipFile(bak_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            if item.filename in ("sp-win-shield.css", "sp-win-shield.js"):
                continue
            raw = zin.read(item.filename)
            if item.filename == "index.html":
                html = raw.decode("utf-8", errors="replace")
                inject_head = '<link href="/sp-win-shield.css" rel="stylesheet"><script src="/sp-win-shield.js"></script>'
                if "</head>" in html and "sp-win-shield.js" not in html:
                    html = html.replace("</head>", inject_head + "</head>", 1)
                    patched_html = True
                raw = html.encode("utf-8")
            elif item.filename.endswith(".js"):
                txt = raw.decode("utf-8", errors="ignore")
                if any(k in txt for k in ("adsEnabled", "isHptoHidden", "isPremium", "catalogue", "enablePodcastCreatorSponsorships", "hideUpgradeCTA", "adsCoreConnector")):
                    new_txt, n = patch_js_text(item.filename, txt)
                    if n:
                        raw = new_txt.encode("utf-8")
                        total_js_patches += n
            zout.writestr(item, raw)

        zout.writestr("sp-win-shield.css", SHIELD_CSS.encode("utf-8"))
        zout.writestr("sp-win-shield.js", SHIELD_JS.encode("utf-8"))

    shutil.move(str(tmp_path), str(spa_path))
    print(f"[OK] Patched {spa_path} (index.html={patched_html}, js_rewrites={total_js_patches}, injected sp-win-shield.js/css)")


def restore_spa(spa_path: Path) -> None:
    bak_path = spa_path.with_suffix(".spa.bak")
    if not bak_path.exists():
        print(f"[INFO] No backup found at {bak_path}; nothing to restore.")
        return
    shutil.copy2(bak_path, spa_path)
    print(f"[OK] Restored {spa_path} from {bak_path}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Patch or restore Spotify Win32 xpui.spa")
    ap.add_argument("--spa", type=Path, default=default_spa_path(), help="Path to xpui.spa")
    ap.add_argument("--restore", action="store_true", help="Restore xpui.spa from xpui.spa.bak")
    args = ap.parse_args()

    if args.restore:
        restore_spa(args.spa)
    else:
        patch_spa(args.spa)


if __name__ == "__main__":
    main()
