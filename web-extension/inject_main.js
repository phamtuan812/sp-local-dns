(() => {
  "use strict";

  const CFG_EVENT = "sp-local-config";
  const STAT_EVENT = "sp-local-stat";

  const state = {
    adblock: true,
    patchProto: true,
    autoSkip: true,
    backgroundPlay: true,
    hideUpsell: true,
    hotkeys: true,
  };

  window.addEventListener(CFG_EVENT, (ev) => {
    if (ev.detail && typeof ev.detail === "object") {
      Object.assign(state, ev.detail);
    }
  });

  function reportBlocked(count = 1) {
    if (count <= 0) return;
    try {
      window.dispatchEvent(new CustomEvent(STAT_EVENT, { detail: { blocked: count } }));
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 1. Zero-Eval, CSP-Safe Protobuf Wire Patcher (BootstrapResponse & UCS)
  // ---------------------------------------------------------------------------
  const textEnc = new TextEncoder();
  const textDec = new TextDecoder();

  function readVarint(buf, pos) {
    let val = 0;
    let shift = 0;
    let i = pos;
    while (i < buf.length && i - pos < 10) {
      const b = buf[i++];
      if (shift < 28) {
        val |= (b & 0x7f) << shift;
      } else {
        val += (b & 0x7f) * Math.pow(2, shift);
      }
      if ((b & 0x80) === 0) return { val: val >>> 0, next: i };
      shift += 7;
    }
    throw new Error("Invalid protobuf varint");
  }

  function writeVarint(val) {
    const out = [];
    let n = val >>> 0;
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    out.push(n);
    return out;
  }

  function concatU8(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  function splitWireFields(buf) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
      const fieldStart = pos;
      const tagRes = readVarint(buf, pos);
      const tag = tagRes.val;
      pos = tagRes.next;
      const fieldNo = tag >>> 3;
      const wireType = tag & 7;
      if (fieldNo === 0) throw new Error("Zero field number");

      let valStart = pos;
      let valEnd = pos;
      if (wireType === 0) {
        const v = readVarint(buf, pos);
        valEnd = v.next;
      } else if (wireType === 1) {
        valEnd = pos + 8;
      } else if (wireType === 2) {
        const lenRes = readVarint(buf, pos);
        valStart = lenRes.next;
        valEnd = valStart + lenRes.val;
      } else if (wireType === 5) {
        valEnd = pos + 4;
      } else {
        throw new Error(`Unsupported wire type ${wireType}`);
      }
      if (valEnd > buf.length) throw new Error("Truncated protobuf field");

      fields.push({
        fieldNo,
        wireType,
        raw: buf.subarray(fieldStart, valEnd),
        payload: buf.subarray(valStart, valEnd),
      });
      pos = valEnd;
    }
    return fields;
  }

  function encodeLengthDelimited(fieldNo, payload) {
    const tag = writeVarint((fieldNo << 3) | 2);
    const len = writeVarint(payload.length);
    const header = new Uint8Array(tag.length + len.length);
    header.set(tag, 0);
    header.set(len, tag.length);
    return concatU8([header, payload]);
  }

  function buildTargetAttributes() {
    const expireDate = new Date();
    expireDate.setMonth(expireDate.getMonth() + 1);
    const endDateStr = expireDate.toISOString().split(".")[0] + "Z";

    return {
      "smart-shuffle": { s: "AVAILABLE" },
      "is-euterpe": { b: true },
      "has-audiobooks-subscription": { b: true },
      type: { s: "premium" },
      "payments-initial-campaign": { s: "prepaid" },
      "subscription-enddate": { s: endDateStr },
      "social-session-free-tier": { b: false },
      can_use_superbird: { b: true },
      "jam-social-session": { s: "EXPANDED" },
      offline: { b: true },
      "audio-quality": { s: "1" },
      "shuffle-algorithm": { s: "RANDOM" },
      "is-thalia": { b: true },
      shuffle: { b: false },
      "is-pigeon": { b: true },
      "nft-disabled": { s: "1" },
      libspotify: { b: true },
      "high-bitrate": { b: true },
      unrestricted: { b: true },
      catalogue: { s: "premium" },
      "your-library-tags": { b: true },
      ads: { b: false },
      "on-demand": { b: true },
      name: { s: "Spotify Premium" },
      "loudness-levels": { s: "1:-5.0,0.0,3.0:-2.0" },
      "product-expiry": { s: endDateStr },
      "social-session": { b: true },
      "pick-and-shuffle": { b: false },
      "offline-backup": { s: "UNRESTRICTED" },
      "lyrics-offline": { b: true },
      "financial-product": { s: "pr:premium,tc:0" },
      "streaming-rules": { s: "" },
      "mixing-tools": { s: "EDIT" },
      mobile: { b: true },
      "player-license": { s: "premium" },
      "com.spotify.madprops.use.ucs.product.state": { b: true },
      "com.spotify.madprops.delivered.by.ucs": { b: true },
    };
  }

  function encodeAccountAttrEntry(key, spec) {
    // AccountAttribute: field 2 = boolValue (varint), field 4 = stringValue (bytes)
    let attrMsg;
    if ("b" in spec) {
      attrMsg = new Uint8Array([0x10, spec.b ? 1 : 0]); // (2 << 3) | 0 = 0x10
    } else {
      attrMsg = encodeLengthDelimited(4, textEnc.encode(String(spec.s)));
    }
    const keyPart = encodeLengthDelimited(1, textEnc.encode(key));
    const valPart = encodeLengthDelimited(2, attrMsg);
    return encodeLengthDelimited(1, concatU8([keyPart, valPart]));
  }

  function extractMapEntryKey(entryBuf) {
    const sub = splitWireFields(entryBuf);
    for (const f of sub) {
      if (f.fieldNo === 1 && f.wireType === 2) {
        return textDec.decode(f.payload);
      }
    }
    return null;
  }

  function patchAccountAttributesResponse(buf) {
    const fields = splitWireFields(buf);
    const targetAttrs = buildTargetAttributes();
    const outParts = [];

    for (const f of fields) {
      if (f.fieldNo === 1 && f.wireType === 2) {
        const key = extractMapEntryKey(f.payload);
        if (key && Object.prototype.hasOwnProperty.call(targetAttrs, key)) {
          continue; // replaced below
        }
      }
      outParts.push(f.raw);
    }

    for (const [k, spec] of Object.entries(targetAttrs)) {
      outParts.push(encodeAccountAttrEntry(k, spec));
    }
    return concatU8(outParts);
  }

  function patchNestedMessage(buf, pathFields, leafPatcher) {
    const fields = splitWireFields(buf);
    const targetField = pathFields[0];
    let hit = false;
    const outParts = [];

    for (const f of fields) {
      if (f.fieldNo === targetField && f.wireType === 2) {
        if (pathFields.length === 1) {
          const nextPayload = leafPatcher(f.payload);
          outParts.push(encodeLengthDelimited(targetField, nextPayload));
          hit = true;
        } else {
          const child = patchNestedMessage(f.payload, pathFields.slice(1), leafPatcher);
          if (child.patched) {
            outParts.push(encodeLengthDelimited(targetField, child.bytes));
            hit = true;
          } else {
            outParts.push(f.raw);
          }
        }
      } else {
        outParts.push(f.raw);
      }
    }
    return { patched: hit, bytes: hit ? concatU8(outParts) : buf };
  }

  function patchSpotifyProtobuf(url, u8) {
    if (!(u8 instanceof Uint8Array) || u8.length < 4) return null;
    // BootstrapResponse -> ucsResponseV0(2) -> success(1) -> customization(1) -> success(1) -> accountAttributesSuccess(3)
    // UcsResponseWrapper -> success(1) -> accountAttributesSuccess(3)
    const isBootstrap = /bootstrap\/v1\/bootstrap/i.test(url);
    const isCustomize = /user-customization-service\/v1\/customize/i.test(url);
    if (!isBootstrap && !isCustomize) return null;

    const pathFields = isBootstrap ? [2, 1, 1, 1, 3] : [1, 3];
    const res = patchNestedMessage(u8, pathFields, patchAccountAttributesResponse);
    return res.patched ? res.bytes : null;
  }

  // Expose helper for automated verification in Node/DevTools
  try {
    window.__spPatchProtobuf = patchSpotifyProtobuf;
  } catch {}

  // ---------------------------------------------------------------------------
  // 2. Patch SSR Base64 Initial State (<script id="initial-state" / "appServerConfig">)
  // ---------------------------------------------------------------------------
  function applyAccountAttrObject(attrs) {
    if (!attrs || typeof attrs !== "object") return 0;
    let changed = 0;
    const target = buildTargetAttributes();
    for (const [k, spec] of Object.entries(target)) {
      const nextVal = "b" in spec ? spec.b : spec.s;
      if (attrs[k] !== nextVal) {
        attrs[k] = nextVal;
        changed++;
      }
    }
    return changed;
  }

  function patchSsrScriptEl(el) {
    if (!state.patchProto || !el || el.__spPatched) return;
    const id = el.id || "";
    if (id !== "initial-state" && id !== "appServerConfig" && id !== "config") return;
    const rawText = (el.textContent || "").trim();
    if (!rawText) return;

    try {
      let decodedStr = rawText;
      let wasBase64 = false;
      if (rawText[0] !== "{") {
        const bin = atob(rawText);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        decodedStr = textDec.decode(bytes);
        wasBase64 = true;
      }
      const obj = JSON.parse(decodedStr);
      let changed = cleanSpotifyJson(obj);
      if (obj.accountAttributes && typeof obj.accountAttributes === "object") {
        changed += applyAccountAttrObject(obj.accountAttributes);
      }
      if (obj.session?.productState && typeof obj.session.productState === "object") {
        changed += applyAccountAttrObject(obj.session.productState);
      }
      if (changed > 0) {
        const nextJson = JSON.stringify(obj);
        if (wasBase64) {
          const outBytes = textEnc.encode(nextJson);
          let bin = "";
          for (let i = 0; i < outBytes.length; i++) bin += String.fromCharCode(outBytes[i]);
          el.textContent = btoa(bin);
        } else {
          el.textContent = nextJson;
        }
        el.__spPatched = true;
        reportBlocked(1);
      }
    } catch {}
  }

  try {
    const ssrObserver = new MutationObserver((muts) => {
      if (!state.patchProto) return;
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType === 1 && node.tagName === "SCRIPT") {
            patchSsrScriptEl(node);
          }
        }
      }
    });
    if (document.documentElement) {
      ssrObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        for (const id of ["initial-state", "appServerConfig", "config"]) {
          const el = document.getElementById(id);
          if (el) patchSsrScriptEl(el);
        }
      },
      { once: true }
    );
  } catch {}

  // ---------------------------------------------------------------------------
  // 3. Recursive JSON Cleaner for Spotify Web API & Pathfinder Responses
  // ---------------------------------------------------------------------------
  const AD_OBJECT_KEYS = new Set([
    "ads",
    "adSlots",
    "ad_slots",
    "adBreaks",
    "ad_breaks",
    "inAppMessages",
    "sponsored",
    "billboard",
    "marquee",
  ]);

  function cleanSpotifyJson(root) {
    let changed = 0;
    const seen = new WeakSet();

    function walk(node, depth) {
      if (depth > 32 || !node || typeof node !== "object") return;
      if (seen.has(node)) return;
      seen.add(node);

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const item = node[i];
          if (item && typeof item === "object") {
            const uri = String(item.uri || item.contextUri || "");
            const kind = String(item.__typename || item.type || "");
            if (
              uri.startsWith("spotify:ad:") ||
              /^(AdSlot|Sponsored|Upsell|Marquee)/i.test(kind)
            ) {
              node.splice(i, 1);
              changed++;
              continue;
            }
          }
          walk(item, depth + 1);
        }
        return;
      }

      if (state.patchProto) {
        if (node.product === "free" || node.product === "open") {
          node.product = "premium";
          changed++;
        }
        if (node.catalogue === "free") {
          node.catalogue = "premium";
          changed++;
        }
        if (node.ads === true) {
          node.ads = false;
          changed++;
        }
        if (node["on-demand"] === false) {
          node["on-demand"] = true;
          changed++;
        }
        if (node.shuffle === true && typeof node.catalogue === "string") {
          node.shuffle = false;
          changed++;
        }
        if (node.isPremium === false) {
          node.isPremium = true;
          changed++;
        }
      }

      if (state.adblock) {
        for (const key of Object.keys(node)) {
          if (AD_OBJECT_KEYS.has(key)) {
            if (Array.isArray(node[key]) && node[key].length > 0) {
              node[key] = [];
              changed++;
              continue;
            }
            if (node[key] && typeof node[key] === "object") {
              delete node[key];
              changed++;
              continue;
            }
          }
          walk(node[key], depth + 1);
        }
      } else {
        for (const key of Object.keys(node)) {
          walk(node[key], depth + 1);
        }
      }
    }

    walk(root, 0);
    if (changed > 0) reportBlocked(changed);
    return changed;
  }

  // ---------------------------------------------------------------------------
  // 4. Patch fetch() & XMLHttpRequest (Block Ads + Protobuf Patch + JSON Clean)
  // ---------------------------------------------------------------------------
  const BLOCK_AD_URL_RE =
    /\/(ads|ad-logic|gabo-receiver-service)\/|adeventtracker\.spotify\.com/i;

  const PROTO_URL_RE =
    /\/(bootstrap\/v1\/bootstrap|user-customization-service\/v1\/customize)(\?|$)/i;

  const CLEAN_JSON_URL_RE =
    /\/(v1\/me|melody\/v1\/product_state|pathfinder\/v1\/query|user-customization-service\/v1\/customize|bootstrap\/v1\/bootstrap|connect-state\/v1\/)/i;

  function stripConditionalHeadersFromInit(init) {
    if (!init || !init.headers) return init;
    const h = new Headers(init.headers);
    h.delete("if-none-match");
    h.delete("if-modified-since");
    return { ...init, headers: h };
  }

  const origFetch = window.fetch;
  window.fetch = async function patchedFetch(input, init) {
    const url = typeof input === "string" ? input : input?.url || "";

    if (state.adblock && BLOCK_AD_URL_RE.test(url)) {
      reportBlocked(1);
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    let nextInput = input;
    let nextInit = init;
    const isProtoTarget = state.patchProto && PROTO_URL_RE.test(url);
    if (isProtoTarget) {
      if (nextInit && nextInit.headers) {
        nextInit = stripConditionalHeadersFromInit(nextInit);
      } else if (input instanceof Request && (input.headers.has("if-none-match") || input.headers.has("if-modified-since"))) {
        const h = new Headers(input.headers);
        h.delete("if-none-match");
        h.delete("if-modified-since");
        nextInput = new Request(input, { headers: h });
      }
    }

    const resp = await origFetch.call(this, nextInput, nextInit);
    const ct = (resp.headers.get("content-type") || "").toLowerCase();

    // Binary Protobuf patch for bootstrap & user-customization-service
    if (
      isProtoTarget &&
      resp.status === 200 &&
      (ct.includes("application/x-protobuf") ||
        ct.includes("application/protobuf") ||
        ct.includes("application/octet-stream"))
    ) {
      try {
        const buf = new Uint8Array(await resp.clone().arrayBuffer());
        const patched = patchSpotifyProtobuf(url, buf);
        if (patched) {
          reportBlocked(1);
          const headers = new Headers(resp.headers);
          headers.delete("content-length");
          headers.delete("content-encoding");
          return new Response(patched, {
            status: resp.status,
            statusText: resp.statusText,
            headers,
          });
        }
      } catch {}
      return resp;
    }

    if ((!state.adblock && !state.patchProto) || !CLEAN_JSON_URL_RE.test(url)) return resp;
    if (!ct.includes("application/json")) return resp;

    try {
      const cloned = resp.clone();
      const data = await cloned.json();
      const changed = cleanSpotifyJson(data);
      if (changed === 0) return resp;

      const headers = new Headers(resp.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(JSON.stringify(data), {
        status: resp.status,
        statusText: resp.statusText,
        headers,
      });
    } catch {
      return resp;
    }
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
    this.__spUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function patchedSetHeader(name, value) {
    if (
      state.patchProto &&
      this.__spUrl &&
      PROTO_URL_RE.test(this.__spUrl) &&
      /^if-(none-match|modified-since)$/i.test(String(name || ""))
    ) {
      return;
    }
    return origSetHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function patchedSend() {
    const url = this.__spUrl || "";
    const isProto = state.patchProto && PROTO_URL_RE.test(url);
    const isJson = (state.adblock || state.patchProto) && CLEAN_JSON_URL_RE.test(url);

    if (isProto || isJson) {
      this.addEventListener("readystatechange", function onReady() {
        if (this.readyState !== 4 || this.status !== 200) return;
        const rt = this.responseType;

        if (isProto && rt === "arraybuffer" && this.response instanceof ArrayBuffer) {
          try {
            const patched = patchSpotifyProtobuf(url, new Uint8Array(this.response));
            if (patched) {
              reportBlocked(1);
              const ab = patched.buffer.slice(patched.byteOffset, patched.byteOffset + patched.byteLength);
              Object.defineProperty(this, "response", { configurable: true, value: ab });
            }
          } catch {}
          return;
        }

        if (isJson && (!rt || rt === "text" || rt === "json")) {
          try {
            const text = rt === "json" ? JSON.stringify(this.response) : this.responseText;
            if (!text || (text[0] !== "{" && text[0] !== "[")) return;
            const parsed = JSON.parse(text);
            const changed = cleanSpotifyJson(parsed);
            if (changed === 0) return;

            const patched = JSON.stringify(parsed);
            Object.defineProperty(this, "responseText", { configurable: true, value: patched });
            Object.defineProperty(this, "response", {
              configurable: true,
              value: rt === "json" ? parsed : patched,
            });
          } catch {}
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // 5. Spotify Dealer WebSocket Filter (Drop hm://ads/* & spotify:ad:*)
  // ---------------------------------------------------------------------------
  const DEALER_WS_RE = /dealer\.spotify\.com/i;
  const AD_WS_PAYLOAD_RE = /hm:\/\/(ads|ad-logic)\/|"spotify:ad:/i;

  const OrigWebSocket = window.WebSocket;
  if (typeof OrigWebSocket === "function") {
    const PatchedWebSocket = function (url, protocols) {
      const ws =
        protocols !== undefined
          ? new OrigWebSocket(url, protocols)
          : new OrigWebSocket(url);

      if (DEALER_WS_RE.test(String(url || ""))) {
        const origAdd = ws.addEventListener.bind(ws);
        ws.addEventListener = function (type, listener, options) {
          if (type === "message" && typeof listener === "function") {
            const wrapped = function (ev) {
              if (state.adblock && typeof ev?.data === "string" && AD_WS_PAYLOAD_RE.test(ev.data)) {
                reportBlocked(1);
                return;
              }
              return listener.call(this, ev);
            };
            return origAdd(type, wrapped, options);
          }
          return origAdd(type, listener, options);
        };

        let onMsgHandler = null;
        Object.defineProperty(ws, "onmessage", {
          configurable: true,
          get() {
            return onMsgHandler;
          },
          set(fn) {
            onMsgHandler = fn;
            origAdd("message", (ev) => {
              if (state.adblock && typeof ev?.data === "string" && AD_WS_PAYLOAD_RE.test(ev.data)) {
                reportBlocked(1);
                return;
              }
              if (typeof fn === "function") fn.call(ws, ev);
            });
          },
        });
      }
      return ws;
    };
    PatchedWebSocket.prototype = OrigWebSocket.prototype;
    Object.assign(PatchedWebSocket, OrigWebSocket);
    window.WebSocket = PatchedWebSocket;
  }

  // ---------------------------------------------------------------------------
  // 6. Audio Ad Auto-Mute & Fast-Forward Fallback
  // ---------------------------------------------------------------------------
  const trackedMedia = new Set();
  const origMediaPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function patchedPlay() {
    trackedMedia.add(this);
    return origMediaPlay.apply(this, arguments);
  };

  let adActive = false;
  const savedMuteStates = new WeakMap();

  function isSpotifyAdPlaying() {
    if (document.querySelector('[data-testid="context-item-info-ad-title"]')) return true;
    if (document.querySelector('[data-testid="ad-slot-container"] audio, [data-testid="ad-slot-container"] video')) {
      return true;
    }
    const t = (document.title || "").trim();
    if (/^(Advertisement|Spotify\s*[–-]\s*Advertisement|Quảng cáo)/i.test(t)) return true;
    return false;
  }

  function tickAudioGuard() {
    if (!state.adblock || !state.autoSkip) return;
    const mediaList = new Set([
      ...trackedMedia,
      ...document.querySelectorAll("audio, video"),
    ]);

    const playingAd = isSpotifyAdPlaying();
    if (playingAd) {
      if (!adActive) {
        adActive = true;
        reportBlocked(1);
      }
      for (const m of mediaList) {
        if (!savedMuteStates.has(m)) {
          savedMuteStates.set(m, { muted: m.muted, rate: m.playbackRate || 1 });
        }
        m.muted = true;
        try {
          if (Number.isFinite(m.duration) && m.duration > 0 && m.currentTime < m.duration - 0.25) {
            m.currentTime = m.duration;
          } else {
            m.playbackRate = 16;
          }
        } catch {}
      }
    } else if (adActive) {
      adActive = false;
      for (const m of mediaList) {
        const prev = savedMuteStates.get(m);
        if (prev) {
          m.muted = prev.muted;
          try {
            m.playbackRate = prev.rate;
          } catch {}
          savedMuteStates.delete(m);
        }
      }
    }
  }

  setInterval(tickAudioGuard, 350);

  // ---------------------------------------------------------------------------
  // 7. Background Playback Keep-Alive
  // ---------------------------------------------------------------------------
  try {
    const origHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, "hidden");
    const origVisDesc = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get() {
        if (state.backgroundPlay) return false;
        return origHiddenDesc ? origHiddenDesc.get.call(document) : false;
      },
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get() {
        if (state.backgroundPlay) return "visible";
        return origVisDesc ? origVisDesc.get.call(document) : "visible";
      },
    });
  } catch {}

  for (const evtName of ["visibilitychange", "webkitvisibilitychange"]) {
    window.addEventListener(
      evtName,
      (ev) => {
        if (state.backgroundPlay) {
          ev.stopImmediatePropagation();
        }
      },
      true
    );
  }

  // ---------------------------------------------------------------------------
  // 8. Hotkeys (Alt+L -> Lyrics, Alt+M -> Mute)
  // ---------------------------------------------------------------------------
  window.addEventListener("keydown", (e) => {
    if (!state.hotkeys || !e.altKey || e.ctrlKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === "l") {
      const btn = document.querySelector('[data-testid="lyrics-button"]');
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    } else if (k === "m") {
      const btn = document.querySelector('[data-testid="volume-bar-toggle-mute-button"]');
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 9. Account Overview Page UI Override (www.spotify.com/*/account/*)
  // ---------------------------------------------------------------------------
  if (location.hostname === "www.spotify.com" && /\/account(\/|$)/i.test(location.pathname)) {
    function patchAccountOverviewDom() {
      if (!state.patchProto || !document.body) return;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const txt = (node.nodeValue || "").trim();
        if (/^Spotify Free$/i.test(txt)) {
          node.nodeValue = node.nodeValue.replace(/Spotify Free/i, "Spotify Premium");
          if (node.parentElement) {
            node.parentElement.style.color = "#1ed760";
          }
        }
      }
      if (state.hideUpsell) {
        for (const el of document.querySelectorAll('a[href*="/premium"], button')) {
          const t = (el.textContent || "").trim();
          if (/^(Dùng Premium|Join Premium|Explore Premium|Nâng cấp)$/i.test(t)) {
            const card = el.closest("a, section, article, div[class]") || el;
            if (card && card.offsetHeight > 0 && card.offsetHeight < 260 && card.offsetWidth < 600) {
              card.style.display = "none";
            }
          }
        }
      }
    }

    const acctObs = new MutationObserver(() => patchAccountOverviewDom());
    const startAcct = () => {
      if (!document.body) return;
      patchAccountOverviewDom();
      acctObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", startAcct, { once: true });
    } else {
      startAcct();
    }
  }
})();
