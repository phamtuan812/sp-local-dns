(() => {
  "use strict";

  const CFG_EVENT = "sp-local-config";
  const STAT_EVENT = "sp-local-stat";

  const DEFAULT_CFG = {
    adblock: true,
    patchProto: true,
    autoSkip: true,
    backgroundPlay: true,
    hideUpsell: true,
    hotkeys: true,
  };

  function applyConfig(cfg) {
    const merged = { ...DEFAULT_CFG, ...cfg };
    document.documentElement.classList.toggle("sp-ext-hide-upsell", !!merged.hideUpsell);
    document.documentElement.classList.toggle("sp-ext-adblock", !!merged.adblock);
    window.dispatchEvent(new CustomEvent(CFG_EVENT, { detail: merged }));
  }

  chrome.storage.local.get(DEFAULT_CFG, (res) => {
    applyConfig(res || DEFAULT_CFG);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let relevant = false;
    for (const k of Object.keys(DEFAULT_CFG)) {
      if (changes[k]) {
        relevant = true;
        break;
      }
    }
    if (relevant) {
      chrome.storage.local.get(DEFAULT_CFG, (res) => applyConfig(res || DEFAULT_CFG));
    }
  });

  let pendingCount = 0;
  let flushTimer = null;

  window.addEventListener(STAT_EVENT, (ev) => {
    const n = Number(ev.detail?.blocked || 0);
    if (n <= 0) return;
    pendingCount += n;
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      const add = pendingCount;
      pendingCount = 0;
      flushTimer = null;
      chrome.storage.local.get({ blockedCount: 0 }, (res) => {
        chrome.storage.local.set({ blockedCount: (res.blockedCount || 0) + add });
      });
    }, 600);
  });
})();
