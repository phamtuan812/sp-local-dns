"use strict";

function buildPortalHtml(cfg, stats) {
  const ip = cfg.advertiseIp || (cfg.publicIp && cfg.publicIp.trim()) || cfg.bindIp;
  const isPublic = Boolean(cfg.publicIp && cfg.publicIp.trim());
  const netLabel = cfg.allowCellular !== false ? "Wi-Fi + 4G/5G" : "Wi-Fi Only";
  const portalUrl = `http://${ip}:${cfg.portalPort}`;
  const managedDomains = [
    ...(cfg.hijackDomains || []),
    "*-spclient.spotify.com",
  ];

  const domainChips = managedDomains
    .map((d) => `<span class="domain-chip">${d}</span>`)
    .join("");

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>SP-Local-DNS · Control Console</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root {
    --bg-void: #070908;
    --bg-surface: #0f1311;
    --bg-elevated: #161c18;
    --border-subtle: rgba(255, 255, 255, 0.06);
    --border-strong: rgba(255, 255, 255, 0.12);
    --text-primary: #f7f8f8;
    --text-secondary: #a6b0aa;
    --text-muted: #68736c;
    --accent-sp: #1ed760;
    --accent-sp-soft: rgba(30, 215, 96, 0.14);
    --accent-red: #ff5c5c;
    --accent-blue: #55b3ff;
    --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --ease: cubic-bezier(0.22, 1, 0.36, 1);
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }

  html {
    background: var(--bg-void);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-feature-settings: "calt", "kern", "liga", "ss03";
    -webkit-font-smoothing: antialiased;
  }

  body {
    min-height: 100dvh;
    background:
      radial-gradient(620px 300px at 50% -80px, rgba(30, 215, 96, 0.16), rgba(30, 215, 96, 0) 70%),
      var(--bg-void);
    padding: 24px 16px 48px;
    letter-spacing: 0.15px;
    line-height: 1.5;
  }

  .wrap {
    max-width: 780px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .brand-mark {
    width: 40px;
    height: 40px;
    border-radius: 11px;
    background: linear-gradient(180deg, #25e86b 0%, #169c46 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.38),
      inset 0 -1px 0 rgba(0, 0, 0, 0.25),
      0 10px 24px rgba(30, 215, 96, 0.26);
    flex-shrink: 0;
  }

  .brand-mark svg {
    width: 21px;
    height: 21px;
    stroke: #07130b;
    fill: none;
    stroke-width: 2.2;
    stroke-linecap: round;
  }

  .brand h1 {
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.2px;
    line-height: 1.2;
  }

  .brand p {
    font-size: 12.5px;
    color: var(--text-secondary);
  }

  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--accent-sp-soft);
    border: 1px solid rgba(30, 215, 96, 0.28);
    color: var(--accent-sp);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 500;
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 10px currentColor;
  }

  .endpoint-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    border-radius: 12px;
    padding: 10px 14px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  }

  .ep-list {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .ep-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-mono);
    font-size: 12px;
    color: var(--text-primary);
    background: var(--bg-elevated);
    border: 1px solid var(--border-subtle);
    padding: 4px 9px;
    border-radius: 7px;
  }

  .ep-chip span {
    color: var(--text-muted);
    font-size: 10.5px;
  }

  .copy-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: 12px;
    font-weight: 500;
    padding: 6px 12px;
    border-radius: 8px;
    cursor: pointer;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07);
    transition: opacity 150ms ease;
  }

  .copy-btn:hover { opacity: 0.72; }
  .copy-btn svg { width: 13px; height: 13px; stroke: currentColor; fill: none; stroke-width: 2; }

  .card {
    background: linear-gradient(180deg, #121714 0%, #0e1210 100%);
    border: 1px solid var(--border-subtle);
    border-radius: 16px;
    padding: 20px;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.05),
      0 12px 32px rgba(0, 0, 0, 0.35);
  }

  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 14px;
  }

  .card-title {
    font-size: 14.5px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .card-badge {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-subtle);
    padding: 3px 8px;
    border-radius: 999px;
  }

  .cta-primary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    text-decoration: none;
    background: rgba(30, 215, 96, 0.94);
    color: #07130b;
    padding: 14px 18px;
    border-radius: 14px;
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.55),
      0 8px 24px rgba(0, 0, 0, 0.4);
    transition: opacity 160ms ease, transform 160ms var(--ease);
    margin-bottom: 10px;
  }

  .cta-primary:hover {
    opacity: 0.92;
    transform: translateY(-1px);
  }

  .cta-main-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .cta-main-title {
    font-size: 14.5px;
    font-weight: 700;
    letter-spacing: 0.1px;
  }

  .cta-main-sub {
    font-size: 12px;
    color: #0f2c19;
    font-weight: 500;
  }

  .cta-tag {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    background: #07130b;
    color: #1ed760;
    padding: 5px 10px;
    border-radius: 999px;
    white-space: nowrap;
  }

  .btn-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 10px;
  }

  @media (max-width: 640px) {
    .btn-grid { grid-template-columns: 1fr; }
  }

  .cta-sec {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    text-decoration: none;
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    padding: 12px 14px;
    border-radius: 11px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
    transition: opacity 150ms ease, border-color 150ms ease;
  }

  .cta-sec:hover {
    opacity: 0.78;
    border-color: rgba(30, 215, 96, 0.32);
  }

  .cta-sec-title {
    font-size: 13px;
    font-weight: 600;
    display: block;
  }

  .cta-sec-sub {
    font-size: 11px;
    color: var(--text-muted);
    display: block;
    margin-top: 1px;
  }

  .cta-sec svg {
    width: 15px;
    height: 15px;
    stroke: var(--text-secondary);
    fill: none;
    stroke-width: 2;
    flex-shrink: 0;
  }

  .stats-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 10px;
  }

  @media (max-width: 600px) {
    .stats-grid { grid-template-columns: repeat(2, 1fr); }
  }

  .stat-tile {
    background: var(--bg-void);
    border: 1px solid var(--border-subtle);
    border-radius: 12px;
    padding: 13px 14px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
  }

  .stat-label {
    font-size: 11.5px;
    color: var(--text-muted);
    font-weight: 500;
  }

  .stat-num {
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.5px;
    font-variant-numeric: tabular-nums;
    margin-top: 4px;
    color: var(--text-primary);
  }

  .stat-tile.ok .stat-num { color: var(--accent-sp); }
  .stat-tile.err .stat-num { color: var(--accent-red); }

  .stat-foot {
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--text-muted);
    margin-top: 2px;
  }

  .domain-wrap {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--border-subtle);
  }

  .domain-chip {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid var(--border-subtle);
    padding: 3px 8px;
    border-radius: 6px;
  }

  .steps {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .step {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }

  .step-num {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    color: var(--text-primary);
    font-family: var(--font-mono);
    font-size: 11.5px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .step-body {
    font-size: 13px;
    color: var(--text-secondary);
  }

  .step-body b {
    color: var(--text-primary);
    font-weight: 600;
  }

  .step-body code {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--accent-sp);
    background: rgba(30, 215, 96, 0.1);
    padding: 1px 6px;
    border-radius: 5px;
  }
</style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M5 9.5c4.5-1.5 9.5-1.2 14 .8"/>
            <path d="M6.5 13.5c3.8-1.1 7.8-.9 11 .7"/>
            <path d="M8 17.2c2.8-.7 5.8-.5 8.2.6"/>
          </svg>
        </div>
        <div>
          <h1>SP-Local-DNS</h1>
          <p>Split-DNS &amp; Spotify Protobuf Patch Console · Isolated Lab</p>
        </div>
      </div>
      <div class="live-pill">
        <span class="live-dot"></span>
        <span id="liveState">${isPublic ? "ONLINE · PUBLIC + LAN" : "ONLINE · SPLIT-DNS"}</span>
      </div>
    </header>

    <section class="endpoint-bar" aria-label="Địa chỉ dịch vụ">
      <div class="ep-list">
        <div class="ep-chip"><span>IP</span>${ip}</div>
        <div class="ep-chip"><span>DNS</span>${cfg.dnsPort}</div>
        <div class="ep-chip"><span>DoT</span>${cfg.dotPort}</div>
        <div class="ep-chip"><span>DoH / MITM</span>${cfg.httpsPort}</div>
      </div>
      <button type="button" class="copy-btn" id="copyIpBtn" data-ip="${ip}">
        <svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
        <span id="copyLabel">Copy IP</span>
      </button>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Cài Profile cho iPhone / iPad</h2>
        <span class="card-badge">Mở bằng Safari</span>
      </div>

      <a class="cta-primary" href="/profiles/sp-local-dns-doh.mobileconfig">
        <div class="cta-main-copy">
          <span class="cta-main-title">Tải Profile Split-DoH + Root CA (${netLabel})</span>
          <span class="cta-main-sub">Chỉ hijack spclient.spotify.com · Login, CDN nhạc &amp; web khác đi thẳng</span>
        </div>
        <span class="cta-tag">Khuyên dùng</span>
      </a>

      <div class="btn-grid">
        <a class="cta-sec" href="/profiles/sp-local-dns-dot.mobileconfig">
          <div>
            <span class="cta-sec-title">Split-DoT + CA (${netLabel})</span>
            <span class="cta-sec-sub">DNS-over-TLS :${cfg.dotPort}</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </a>

        <a class="cta-sec" href="/profiles/sp-local-dns-doh-wifi-only.mobileconfig">
          <div>
            <span class="cta-sec-title">Split-DoH (Wi-Fi Only)</span>
            <span class="cta-sec-sub">Tự ngắt khi chuyển sang 4G/5G</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
        </a>

        <a class="cta-sec" href="/profiles/sp-local-dns-ca-only.mobileconfig">
          <div>
            <span class="cta-sec-title">Root CA Only</span>
            <span class="cta-sec-sub">Tự đặt Wi-Fi DNS = ${ip}</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        </a>

        <a class="cta-sec" href="/certs/ca.crt">
          <div>
            <span class="cta-sec-title">Root CA (.crt)</span>
            <span class="cta-sec-sub">Cho Windows / macOS</span>
          </div>
          <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
        </a>

        <a class="cta-sec" href="/spotify.module">
          <div>
            <span class="cta-sec-title">Shadowrocket (.module)</span>
            <span class="cta-sec-sub">Bản fixed đã pin commit</span>
          </div>
          <svg viewBox="0 0 24 24"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
        </a>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Live Telemetry</h2>
        <span class="card-badge" id="syncTag">Auto-sync 2s</span>
      </div>

      <div class="stats-grid">
        <div class="stat-tile ok">
          <div class="stat-label">Protobuf Patched</div>
          <div class="stat-num" id="stProto">${stats.protoPatched}</div>
          <div class="stat-foot">nebula: <span id="stNeb">${stats.nebulaPatched ?? 0}</span> · rc: <span id="stRc">${stats.remoteConfigPatched ?? 0}</span></div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">Ads Blocked</div>
          <div class="stat-num" id="stAds">${stats.adsBlocked ?? 0}</div>
          <div class="stat-foot">URL rw: <span id="stUrl">${stats.urlRewritten}</span></div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">Cache Stripped</div>
          <div class="stat-num" id="stHdr">${stats.cacheHeadersStripped}</div>
          <div class="stat-foot">no-304 headers</div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">DNS Hijacked</div>
          <div class="stat-num" id="stHijack">${stats.dnsHijacked}</div>
          <div class="stat-foot">Total DNS: <span id="stDns">${stats.dnsQueries}</span></div>
        </div>
        <div class="stat-tile">
          <div class="stat-label">DoH Queries</div>
          <div class="stat-num" id="stDoh">${stats.dohQueries}</div>
          <div class="stat-foot">Proxied: <span id="stProxy">${stats.proxiedRequests}</span></div>
        </div>
        <div class="stat-tile ok" id="errTile">
          <div class="stat-label">Upstream Errors</div>
          <div class="stat-num" id="stErr">${stats.upstreamErrors}</div>
          <div class="stat-foot">Fail-safe passthrough</div>
        </div>
      </div>

      <div class="domain-wrap" aria-label="Managed Split-DNS domains">
        ${domainChips}
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">Kích hoạt nhanh trên iOS (chỉ làm 1 lần)</h2>
        <span class="card-badge">${portalUrl}</span>
      </div>

      <div class="steps">
        <div class="step">
          <div class="step-num">01</div>
          <div class="step-body">Mở <code>${portalUrl}</code> bằng <b>Safari</b> &rarr; bấm <b>Tải Profile Split-DoH + Root CA</b> &rarr; chọn <b>Allow</b>.</div>
        </div>
        <div class="step">
          <div class="step-num">02</div>
          <div class="step-body">Vào <b>Settings &gt; General &gt; VPN &amp; Device Management</b> &rarr; cài profile <b>SP-Local-DNS (Split DoH + CA)</b>.</div>
        </div>
        <div class="step">
          <div class="step-num">03</div>
          <div class="step-body">Vào <b>Settings &gt; General &gt; About &gt; Certificate Trust Settings</b> &rarr; bật <b>SP-Local-DNS Root CA</b>, sau đó vuốt tắt hẳn app Spotify rồi mở lại (hoặc đăng xuất/đăng nhập lại để ép tải mới <code>bootstrap</code>).</div>
        </div>
      </div>
    </section>
  </main>

  <script>
    const copyBtn = document.getElementById("copyIpBtn");
    const copyLbl = document.getElementById("copyLabel");
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(copyBtn.dataset.ip);
        copyLbl.textContent = "Đã copy";
        setTimeout(() => { copyLbl.textContent = "Copy IP"; }, 1400);
      } catch {}
    });

    async function pollStatus() {
      try {
        const r = await fetch("/status", { cache: "no-store" });
        if (!r.ok) return;
        const s = await r.json();
        document.getElementById("stProto").textContent = s.protoPatched ?? 0;
        document.getElementById("stNeb").textContent = s.nebulaPatched ?? 0;
        document.getElementById("stRc").textContent = s.remoteConfigPatched ?? 0;
        document.getElementById("stAds").textContent = s.adsBlocked ?? 0;
        document.getElementById("stUrl").textContent = s.urlRewritten ?? 0;
        document.getElementById("stHdr").textContent = s.cacheHeadersStripped ?? 0;
        document.getElementById("stHijack").textContent = s.dnsHijacked ?? 0;
        document.getElementById("stDns").textContent = s.dnsQueries ?? 0;
        document.getElementById("stDoh").textContent = s.dohQueries ?? 0;
        document.getElementById("stProxy").textContent = s.proxiedRequests ?? 0;
        document.getElementById("stErr").textContent = s.upstreamErrors ?? 0;
        const errTile = document.getElementById("errTile");
        errTile.className = "stat-tile " + ((s.upstreamErrors || 0) > 0 ? "err" : "ok");
      } catch {}
    }
    setInterval(pollStatus, 2000);
  </script>
</body>
</html>`;
}

module.exports = { buildPortalHtml };
