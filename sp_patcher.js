"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VENDOR_JSON_SCRIPT = path.join(__dirname, "vendor", "spotify-json.js");

const REWRITE_URL_PATH_RE =
  /^\/(?:artistview\/v1\/artist|album-entity-view\/v2\/album)(?:[/?#]|$)/i;

const NEBULA_ATTRS_RE = /^\/nebula\/v1\/configuration\/attributes(?:\?|$)/i;
const REMOTE_CONFIG_RE = /^\/remote-config-resolver\/v3\/configuration(?:\?|$)/i;
const BOOTSTRAP_RE = /^\/bootstrap\/v1\/bootstrap(?:\?|$)/i;
const CUSTOMIZE_RE = /^\/user-customization-service\/v1\/customize(?:\?|$)/i;
const CAPABILITIES_RE = /^\/device-capabilities\/v1\/capabilities(?:\?|$)/i;
const PLAN_ROW_RE = /\/v1\/GetPremiumPlanRow(?:\?|$)/i;
const PLAN_OVERVIEW_RE = /\/GetPlanOverview(?:\?|$)/i;
const PLAN_BADGE_RE = /\/GetYourPremiumBadge(?:\?|$)/i;

const CACHE_STRIP_RE =
  /^\/(?:nebula\/v1\/configuration\/attributes|remote-config-resolver\/v3\/configuration|bootstrap\/v1\/bootstrap|user-customization-service\/v1\/customize|pam-view-service\/v1\/GetPremiumPlanRow)|\/(?:GetPlanOverview|GetYourPremiumBadge)(?:\?|$)/i;

const BLOCK_AD_RULES = [
  { re: /^\/ads(?:\/|$)/i, body: "", ct: "text/plain" },
  { re: /^\/ad-logic(?:\/|$)/i, body: "", ct: "text/plain" },
  { re: /^\/ad-on-app-open(?:\/|$)/i, body: "", ct: "text/plain" },
  { re: /^\/dac\/view\/v1\//i, body: "", ct: "text/plain" },
  { re: /^\/sponsoredplaylist(?:\/|$)/i, body: "", ct: "text/plain" },
  { re: /^\/ondemand-selector\/v2\/select-ondemand-set/i, body: "", ct: "text/plain" },
  { re: /^\/trials-facade\/start-trial/i, body: '{"result":"NOT_ELIGIBLE"}', ct: "application/json" },
  { re: /^\/premium-marketing\/upsellOffer/i, body: "{}", ct: "application/json" },
  { re: /^\/pendragon\/.*FetchMessage/i, body: "", ct: "text/plain" },
  { re: /^\/esperanto\/.*(?:ad|slot)/i, body: "", ct: "text/plain" },
];

// ---------------------------------------------------------------------------
// Zero-dependency Protobuf wire-format utilities (preserves all unknown fields)
// ---------------------------------------------------------------------------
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
  return Buffer.from(out);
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
    if (fieldNo === 0) throw new Error("Zero protobuf field number");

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
      throw new Error(`Unsupported protobuf wireType=${wireType}`);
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
  return Buffer.concat([tag, len, payload]);
}

function encodeStringField(fieldNo, str) {
  return encodeLengthDelimited(fieldNo, Buffer.from(String(str), "utf8"));
}

function encodeVarintField(fieldNo, val) {
  return Buffer.concat([writeVarint((fieldNo << 3) | 0), writeVarint(val)]);
}

// ---------------------------------------------------------------------------
// 3. Spotify iOS "Your Plan" UI Protobufs (GetPremiumPlanRow / GetPlanOverview / GetYourPremiumBadge)
// ---------------------------------------------------------------------------
function patchPremiumPlanRow(buf) {
  const fields = splitWireFields(buf);
  const outParts = [];
  // Replace field 3 (plan_name), 4 (color_code), 18 (plan_identifier); keep all other fields intact
  for (const f of fields) {
    if (f.fieldNo === 3 || f.fieldNo === 4 || f.fieldNo === 18) continue;
    outParts.push(f.raw);
  }
  outParts.push(encodeStringField(3, "Spotify Premium"));
  outParts.push(encodeStringField(4, "#1ED760"));
  outParts.push(encodeStringField(18, "Premium"));
  return Buffer.concat(outParts);
}

function buildPlanOverviewProtobuf() {
  const encodeFeature = (desc) =>
    Buffer.concat([
      encodeVarintField(1, 1), // IconType.CHECK = 1
      encodeStringField(2, desc),
      encodeStringField(4, "#1ED760"),
    ]);

  const subscription = Buffer.concat([
    encodeVarintField(2, 2), // plan_variant = 2
    encodeStringField(3, "Spotify Premium"),
    encodeStringField(4, "Premium"),
    encodeStringField(5, "#1ED760"),
    encodeLengthDelimited(20, encodeFeature("Nghe nhạc không quảng cáo")),
    encodeLengthDelimited(20, encodeFeature("Phát bài hát theo thứ tự bất kỳ")),
    encodeLengthDelimited(20, encodeFeature("Sắp xếp danh sách chờ nghe")),
  ]);

  const notice = Buffer.concat([
    encodeStringField(1, "Gói Spotify Premium đang hoạt động qua SP-Local-DNS."),
    encodeVarintField(7, 2), // status = 2 (subscription)
  ]);

  return Buffer.concat([
    encodeLengthDelimited(1, subscription),
    encodeLengthDelimited(2, notice),
  ]);
}

function buildPremiumBadgeProtobuf() {
  return Buffer.concat([
    encodeStringField(1, "Premium"),
    encodeVarintField(2, 2),
    encodeStringField(3, "#1ED760"),
  ]);
}

// ---------------------------------------------------------------------------
// 1. Spotify 9.2 AccountAttributesResponse patcher
//    Used directly by GET /nebula/v1/configuration/attributes
//    and nested inside /bootstrap/v1/bootstrap & /user-customization-service/v1/customize
// ---------------------------------------------------------------------------
const REMOVED_ATTR_KEYS = new Set([
  "payment-state",
  "last-premium-activation-date",
  "on-demand-trial",
  "on-demand-trial-in-progress",
  "smart-shuffle",
  "at-signal",
  "feature-set-id-masked",
  "strider-key",
  "is-eligible-for-trial",
  "is-eligible-for-upsell",
  "upsell-state",
  "ad-session-persistence",
  "ad-formats-preroll-video",
  "is-premium-eligible",
]);

function shouldRemoveAttrKey(key) {
  if (REMOVED_ATTR_KEYS.has(key)) return true;
  if (/^is-premium-eligible-v\d+$/i.test(key)) return true;
  return false;
}

function buildSpotify92Attributes() {
  const expiry = new Date();
  expiry.setFullYear(expiry.getFullYear() + 1);
  const endDateStr = expiry.toISOString().split(".")[0] + "Z";

  return {
    ads: { b: false },
    "ab-ad-player-targeting": { s: "0" },
    "allow-advertising-id-transmission": { b: false },
    "restrict-advertising-id-transmission": { b: true },
    can_use_superbird: { b: true },
    "enable-crossfade-product-state": { s: "1" },
    "enable-gapless-product-state": { s: "1" },
    catalogue: { s: "premium" },
    product: { s: "premium" },
    "financial-product": { s: "pr:premium,tc:0" },
    "is-eligible-premium-unboxing": { b: true },
    name: { s: "Spotify Premium" },
    "nft-disabled": { s: "1" },
    "on-demand": { b: true },
    "payments-initial-campaign": { s: "default" },
    "player-license": { s: "premium" },
    "player-license-v2": { s: "premium" },
    "product-expiry": { s: endDateStr },
    "shuffle-eligible": { b: true },
    "streaming-rules": { s: "" },
    "subscription-enddate": { s: endDateStr },
    type: { s: "premium" },
    unrestricted: { b: true },
    // Product-state keys enforced by Spotify 9.2 core
    "audio-ad-frequency": { s: "0" },
    "video-ad-frequency": { s: "0" },
    "ad-formats": { s: "" },
    shuffle: { s: "0" },
    "shuffle-mode": { s: "0" },
    // Neutralize forced-logout daemon triggers
    forced_logout: { s: "" },
    forced_logout_abroad_since: { s: "" },
    force_logout: { s: "" },
    logout_required: { s: "0" },
    session_invalidated: { s: "0" },
    // Note: audio-quality intentionally left unforced (Very High fails to stream on free token)
    "high-bitrate": { b: true },
    "loudness-levels": { s: "1:-5.0,0.0,3.0:-2.0" },
    "pick-and-shuffle": { b: false },
    "mixing-tools": { s: "EDIT" },
    "your-library-tags": { b: true },
    libspotify: { b: true },
    mobile: { b: true },
    "com.spotify.madprops.use.ucs.product.state": { b: true },
    "com.spotify.madprops.delivered.by.ucs": { b: true },
  };
}

function encodeAccountAttrEntry(key, spec) {
  // AccountAttribute: field 2 = boolValue (varint), field 4 = stringValue (bytes)
  const attrMsg =
    "b" in spec
      ? Buffer.from([0x10, spec.b ? 1 : 0])
      : encodeStringField(4, spec.s);
  const keyPart = encodeStringField(1, key);
  const valPart = encodeLengthDelimited(2, attrMsg);
  return encodeLengthDelimited(1, Buffer.concat([keyPart, valPart]));
}

function extractMapEntryKey(entryBuf) {
  const sub = splitWireFields(entryBuf);
  for (const f of sub) {
    if (f.fieldNo === 1 && f.wireType === 2) {
      return f.payload.toString("utf8");
    }
  }
  return null;
}

function patchAccountAttributesResponse(buf) {
  const fields = splitWireFields(buf);
  const targetAttrs = buildSpotify92Attributes();
  const outParts = [];
  let mapEntriesSeen = 0;

  for (const f of fields) {
    if (f.fieldNo === 1 && f.wireType === 2) {
      const key = extractMapEntryKey(f.payload);
      if (key !== null) {
        mapEntriesSeen++;
        if (Object.prototype.hasOwnProperty.call(targetAttrs, key) || shouldRemoveAttrKey(key)) {
          continue;
        }
      }
    }
    outParts.push(f.raw);
  }

  // Guard: do not fabricate AccountAttributesResponse on empty/unrelated payload
  if (mapEntriesSeen === 0) return null;

  for (const [k, spec] of Object.entries(targetAttrs)) {
    outParts.push(encodeAccountAttrEntry(k, spec));
  }
  return Buffer.concat(outParts);
}

// ---------------------------------------------------------------------------
// 2. Spotify 9.2 ResolveResponse (remote-config-resolver/v3/configuration)
//    ResolveResponse { field 1: Configuration { repeated field 3: AssignedValue } }
//    AssignedValue { field 1: Identifier { 1: scope, 2: name }, field 3: BoolValue { 1: bool }, field 5: EnumValue { 1: string } }
// ---------------------------------------------------------------------------
const REMOVED_RC_SCOPES = new Set([
  "ios-feature-queue",
  "ios-ad-on-app-open",
  "ios-feature-adonappopen",
  "marquee",
  "ios-feature-marquee",
  "leavebehindadsbase",
  "ios-feature-leavebehindadsbase",
  "ios-feature-instreamads",
  "ios-adsembedded-embeddedctaelements-impl",
  "ios-adsnowplaying-embeddednpv-impl",
  "ios-adsplatform-elementimpl",
  "ios-system-adssponsoredcontext",
  "ios-feature-adsswift",
  "ios-feature-adsidentitytracking",
]);

const REMOVED_RC_NAMES = new Set([
  "enable_common_capping",
  "enable_pns_common_capping",
  "enable_pick_and_shuffle_common_capping",
  "enable_pick_and_shuffle_dynamic_cap",
  "pick_and_shuffle_timecap",
  "enable_free_on_demand_experiment",
  "enable_free_on_demand_context_menu_experiment",
  "enable_mft_plus_queue",
  "enable_mft_plus_extended_queue",
  "is_remove_from_queue_enabled_for_mft_plus",
  "is_reordering_for_mft_plus_allowed",
  "ad_metadata",
  "ad_slots",
  "should_nova_scroll_use_scrollsita",
]);

const FORCE_BOOL_TRUE_NAMES = new Set([
  "enable_lyrics_share",
  "lyrics_share_enabled",
  "enable_lyrics_sharing",
  "is_lyrics_share_enabled",
  "lyrics_shareable",
  "disable_suggested_tracks_upsell",
  "show_skip_button_during_skippable_ads",
  "sponsored_playlist_v2_header_dismissible",
]);

const FORCE_SCOPED_BOOLS = [
  { scope: "ios-feature-settings", name: "crossfade_enabled", value: true },
  { scope: "ios-feature-settings", name: "automix_enabled", value: true },
  { scope: "core-playback-setup", name: "crossfade_enabled", value: true },
  { scope: "core-player", name: "enable_queue_expiration", value: false },
  { scope: "ios-feature-shuffletoggleupsell", name: "is_enabled_pt2", value: false },
  { scope: "ios-feature-shuffletoggleupsell", name: "linear_upsell_new_style_experiment_enabled", value: false },
  { scope: "ios-feature-shuffletoggleupsell", name: "play_modes_upsell_new_style_experiment_enabled", value: false },
  { scope: "ios-jam-freeusershuffleupsellsheetpage-impl", name: "free_user_shuffle_upsell_sheet_enabled", value: false },
  { scope: "ios-jam-freeuserskipupsellpage-impl", name: "free_user_skip_upsell_sheet_enabled", value: false },
  { scope: "ios-reinventfree-contextualupsellpremiumpromo-impl", name: "is_promo_cta_enabled", value: false },
  { scope: "ios-reinventfree-contextualupsellpremiumpromo-impl", name: "show_time_cap_upsell_with_premium_badge", value: false },
  { scope: "ios-reinventfree-controllerui-impl", name: "enable_video_time_cap_upsell", value: false },
  { scope: "ios-nowplaying-scroll-impl", name: "unified_leavebehind_npv_scroll_music_enabled", value: false },
  { scope: "ios-nowplaying-scroll-impl", name: "unified_leavebehind_npv_scroll_podcast_enabled", value: false },
];

const AD_UPSELL_TOKENS = new Set([
  "ad", "ads", "adsbase", "adsswift", "adonappopen", "instreamads",
  "leavebehind", "leavebehinds", "leavebehindadsbase", "marquee",
  "upsell", "upsells", "sponsored", "adssponsoredcontext", "realtimead",
  "capping", "timecap",
]);

function isAdOrCappingFlag(scope, name) {
  if (name.startsWith("disable_") || name.includes("dismissible") || name.includes("skip_button")) {
    return false;
  }
  const tokens = `${scope}.${name}`.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.some((t) => AD_UPSELL_TOKENS.has(t));
}

function parseIdentifier(idBuf) {
  let scope = "";
  let name = "";
  for (const f of splitWireFields(idBuf)) {
    if (f.fieldNo === 1 && f.wireType === 2) scope = f.payload.toString("utf8");
    if (f.fieldNo === 2 && f.wireType === 2) name = f.payload.toString("utf8");
  }
  return { scope, name };
}

function encodeAssignedBoolValue(scope, name, boolVal) {
  const idPayload = Buffer.concat([encodeStringField(1, scope), encodeStringField(2, name)]);
  const boolPayload = Buffer.from([0x08, boolVal ? 1 : 0]); // BoolValue { field 1: bool }
  const avPayload = Buffer.concat([
    encodeLengthDelimited(1, idPayload),
    encodeLengthDelimited(3, boolPayload),
  ]);
  return encodeLengthDelimited(3, avPayload);
}

function rewriteAssignedValueBool(avFields, boolVal) {
  const parts = [];
  let replaced = false;
  for (const f of avFields) {
    if (f.fieldNo === 3 && f.wireType === 2) {
      parts.push(encodeLengthDelimited(3, Buffer.from([0x08, boolVal ? 1 : 0])));
      replaced = true;
    } else if (f.fieldNo === 4 || f.fieldNo === 5) {
      continue; // clear other oneof variants
    } else {
      parts.push(f.raw);
    }
  }
  if (!replaced) {
    parts.push(encodeLengthDelimited(3, Buffer.from([0x08, boolVal ? 1 : 0])));
  }
  return encodeLengthDelimited(3, Buffer.concat(parts));
}

function rewriteAssignedValueEnum(avFields, enumStr) {
  const parts = [];
  let replaced = false;
  for (const f of avFields) {
    if (f.fieldNo === 5 && f.wireType === 2) {
      parts.push(encodeLengthDelimited(5, encodeStringField(1, enumStr)));
      replaced = true;
    } else if (f.fieldNo === 3 || f.fieldNo === 4) {
      continue;
    } else {
      parts.push(f.raw);
    }
  }
  if (!replaced) {
    parts.push(encodeLengthDelimited(5, encodeStringField(1, enumStr)));
  }
  return encodeLengthDelimited(3, Buffer.concat(parts));
}

function patchConfigurationMessage(cfgBuf) {
  const cfgFields = splitWireFields(cfgBuf);
  const outParts = [];
  const forcedMap = new Map(FORCE_SCOPED_BOOLS.map((r) => [`${r.scope}::${r.name}`, r]));
  const seenForced = new Set();
  let assignedCount = 0;
  let mutated = 0;

  for (const f of cfgFields) {
    if (f.fieldNo !== 3 || f.wireType !== 2) {
      outParts.push(f.raw);
      continue;
    }
    assignedCount++;
    const avFields = splitWireFields(f.payload);
    const idField = avFields.find((af) => af.fieldNo === 1 && af.wireType === 2);
    if (!idField) {
      outParts.push(f.raw);
      continue;
    }
    const { scope, name } = parseIdentifier(idField.payload);
    const scopeLower = scope.toLowerCase();
    const nameLower = name.toLowerCase();
    const pairKey = `${scope}::${name}`;

    if (REMOVED_RC_SCOPES.has(scopeLower) || REMOVED_RC_NAMES.has(nameLower)) {
      mutated++;
      continue;
    }

    if (forcedMap.has(pairKey)) {
      seenForced.add(pairKey);
      outParts.push(rewriteAssignedValueBool(avFields, forcedMap.get(pairKey).value));
      mutated++;
      continue;
    }

    if (nameLower === "playback_timeout_action") {
      outParts.push(rewriteAssignedValueEnum(avFields, "Nothing"));
      mutated++;
      continue;
    }

    if (nameLower === "enable_playback_timeout_service" || nameLower === "enable_playback_timeout_error_ui") {
      outParts.push(rewriteAssignedValueBool(avFields, false));
      mutated++;
      continue;
    }

    if (FORCE_BOOL_TRUE_NAMES.has(nameLower)) {
      outParts.push(rewriteAssignedValueBool(avFields, true));
      mutated++;
      continue;
    }

    // Only flip bool flags that are currently true for ad/upsell/capping cohorts
    const hasBool = avFields.some((af) => af.fieldNo === 3 && af.wireType === 2);
    if (hasBool && isAdOrCappingFlag(scopeLower, nameLower)) {
      outParts.push(rewriteAssignedValueBool(avFields, false));
      mutated++;
      continue;
    }

    outParts.push(f.raw);
  }

  if (assignedCount === 0) return null;

  for (const [pairKey, rule] of forcedMap.entries()) {
    if (!seenForced.has(pairKey)) {
      outParts.push(encodeAssignedBoolValue(rule.scope, rule.name, rule.value));
      mutated++;
    }
  }

  return mutated > 0 ? Buffer.concat(outParts) : null;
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
        if (nextPayload) {
          outParts.push(encodeLengthDelimited(targetField, nextPayload));
          hit = true;
        } else {
          outParts.push(f.raw);
        }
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
  return { patched: hit, bytes: hit ? Buffer.concat(outParts) : buf };
}

function createSpotifyPatcher(cfg) {
  if (!fs.existsSync(VENDOR_JSON_SCRIPT)) {
    throw new Error(`Missing vendored script: ${VENDOR_JSON_SCRIPT}`);
  }
  const jsonScriptSource = fs.readFileSync(VENDOR_JSON_SCRIPT, "utf8");
  const compiledJsonRunner = new Function("$request", "$done", "console", jsonScriptSource);

  const debug = Boolean(cfg.patchOptions?.debug);
  const rewritePlatformEnabled = cfg.patchOptions?.rewritePlatformToIpad !== false;
  const stripCacheEnabled = cfg.patchOptions?.stripCacheHeaders !== false;
  const blockAdsEnabled = cfg.patchOptions?.blockAds !== false;

  const scriptConsole = {
    log: (...args) => {
      if (debug) console.log("[SpotifyScript]", ...args);
    },
    warn: (...args) => {
      if (debug) console.warn("[SpotifyScript]", ...args);
    },
    error: (...args) => console.error("[SpotifyScript]", ...args),
  };

  function matchBlockedAd(pathAndQuery) {
    if (!blockAdsEnabled) return null;
    for (const rule of BLOCK_AD_RULES) {
      if (rule.re.test(pathAndQuery)) return rule;
    }
    return null;
  }

  function isRewritableUrlPath(pathAndQuery) {
    return rewritePlatformEnabled && REWRITE_URL_PATH_RE.test(pathAndQuery);
  }

  function shouldStripCacheHeaders(pathAndQuery) {
    return stripCacheEnabled && CACHE_STRIP_RE.test(pathAndQuery);
  }

  function isPatchableResponse(method, pathAndQuery) {
    const m = String(method || "").toUpperCase();
    if (
      m === "GET" &&
      (NEBULA_ATTRS_RE.test(pathAndQuery) ||
        CAPABILITIES_RE.test(pathAndQuery) ||
        PLAN_ROW_RE.test(pathAndQuery) ||
        PLAN_OVERVIEW_RE.test(pathAndQuery) ||
        PLAN_BADGE_RE.test(pathAndQuery))
    ) {
      return true;
    }
    if (
      m === "POST" &&
      (REMOTE_CONFIG_RE.test(pathAndQuery) ||
        BOOTSTRAP_RE.test(pathAndQuery) ||
        CUSTOMIZE_RE.test(pathAndQuery) ||
        PLAN_OVERVIEW_RE.test(pathAndQuery) ||
        PLAN_BADGE_RE.test(pathAndQuery))
    ) {
      return true;
    }
    return false;
  }

  function rewriteRequestUrl(fullUrl, originalPathAndQuery) {
    if (!rewritePlatformEnabled) {
      return { modified: false, pathAndQuery: originalPathAndQuery, fullUrl };
    }
    let result = null;
    try {
      compiledJsonRunner(
        { url: fullUrl, method: "GET", headers: {} },
        (out) => { result = out || {}; },
        scriptConsole
      );
    } catch (err) {
      console.error(`[SP-JSON-ERR] ${originalPathAndQuery.slice(0, 80)}: ${err.message}`);
      return { modified: false, pathAndQuery: originalPathAndQuery, fullUrl };
    }

    const nextUrl = typeof result?.url === "string" ? result.url : fullUrl;
    if (nextUrl === fullUrl) {
      return { modified: false, pathAndQuery: originalPathAndQuery, fullUrl };
    }
    try {
      const parsed = new URL(nextUrl);
      const nextPath = `${parsed.pathname}${parsed.search}`;
      return {
        modified: nextPath !== originalPathAndQuery || nextUrl !== fullUrl,
        pathAndQuery: nextPath,
        fullUrl: nextUrl,
      };
    } catch {
      return { modified: false, pathAndQuery: originalPathAndQuery, fullUrl };
    }
  }

  function patchResponse({ url, pathAndQuery, method, status, bodyBuffer }) {
    if (!bodyBuffer || bodyBuffer.length === 0) {
      return { modified: false, body: bodyBuffer, engine: "empty", kind: "none" };
    }
    if (status !== 200) {
      return { modified: false, body: bodyBuffer, engine: "non-200", kind: "none" };
    }

    const p = pathAndQuery || (() => {
      try { return new URL(url).pathname; } catch { return ""; }
    })();

    try {
      // 1. Spotify 9.2 GET /nebula/v1/configuration/attributes (root AccountAttributesResponse)
      if (NEBULA_ATTRS_RE.test(p)) {
        const patched = patchAccountAttributesResponse(bodyBuffer);
        if (patched) {
          return { modified: true, body: patched, engine: "wire-pb", kind: "nebula" };
        }
        return { modified: false, body: bodyBuffer, engine: "nebula-noop", kind: "nebula" };
      }

      // 2. Spotify 9.2 POST /remote-config-resolver/v3/configuration (ResolveResponse)
      if (REMOTE_CONFIG_RE.test(p)) {
        const res = patchNestedMessage(bodyBuffer, [1], patchConfigurationMessage);
        if (res.patched) {
          return { modified: true, body: res.bytes, engine: "wire-pb", kind: "remote-config" };
        }
        return { modified: false, body: bodyBuffer, engine: "rc-noop", kind: "remote-config" };
      }

      // 3. Legacy POST /bootstrap/v1/bootstrap (patches both AccountAttributes & ResolveResponse)
      if (BOOTSTRAP_RE.test(p)) {
        let cur = bodyBuffer;
        let hit = false;
        const rAttr = patchNestedMessage(cur, [2, 1, 1, 1, 3], patchAccountAttributesResponse);
        if (rAttr.patched) { cur = rAttr.bytes; hit = true; }
        const rCfg = patchNestedMessage(cur, [2, 1, 1, 1, 1, 1], patchConfigurationMessage);
        if (rCfg.patched) { cur = rCfg.bytes; hit = true; }
        return hit
          ? { modified: true, body: cur, engine: "wire-pb", kind: "bootstrap" }
          : { modified: false, body: bodyBuffer, engine: "bootstrap-noop", kind: "bootstrap" };
      }

      // 4. Legacy POST /user-customization-service/v1/customize
      if (CUSTOMIZE_RE.test(p)) {
        let cur = bodyBuffer;
        let hit = false;
        const rAttr = patchNestedMessage(cur, [1, 3], patchAccountAttributesResponse);
        if (rAttr.patched) { cur = rAttr.bytes; hit = true; }
        const rCfg = patchNestedMessage(cur, [1, 1, 1], patchConfigurationMessage);
        if (rCfg.patched) { cur = rCfg.bytes; hit = true; }
        return hit
          ? { modified: true, body: cur, engine: "wire-pb", kind: "customize" }
          : { modified: false, body: bodyBuffer, engine: "customize-noop", kind: "customize" };
      }

      // 5. GET /pam-view-service/v1/GetPremiumPlanRow (Your Plan row in iOS Settings)
      if (PLAN_ROW_RE.test(p)) {
        const patched = patchPremiumPlanRow(bodyBuffer);
        return { modified: true, body: patched, engine: "wire-pb", kind: "plan-row" };
      }

      // 6. GetPlanOverview (Your Plan detail page in iOS Settings)
      if (PLAN_OVERVIEW_RE.test(p)) {
        return { modified: true, body: buildPlanOverviewProtobuf(), engine: "wire-pb", kind: "plan-overview" };
      }

      // 7. GetYourPremiumBadge
      if (PLAN_BADGE_RE.test(p)) {
        return { modified: true, body: buildPremiumBadgeProtobuf(), engine: "wire-pb", kind: "plan-badge" };
      }

      // 8. GET /device-capabilities/v1/capabilities (JSON)
      if (CAPABILITIES_RE.test(p)) {
        const parsed = JSON.parse(bodyBuffer.toString("utf8"));
        parsed.effective_license = "premium";
        if (parsed.supports_hifi && typeof parsed.supports_hifi === "object") {
          parsed.supports_hifi.fully_supported = true;
          parsed.supports_hifi.user_eligible = true;
        }
        return {
          modified: true,
          body: Buffer.from(JSON.stringify(parsed), "utf8"),
          engine: "json-patch",
          kind: "capabilities",
        };
      }
    } catch (err) {
      console.error(`[SP-PATCH-ERR] ${p.slice(0, 64)}: ${err.message}`);
      return { modified: false, body: bodyBuffer, engine: "err-fallback", kind: "error" };
    }

    return { modified: false, body: bodyBuffer, engine: "pass", kind: "none" };
  }

  return {
    matchBlockedAd,
    isRewritableUrlPath,
    isPatchableResponse,
    isPatchableProtoRequest: isPatchableResponse,
    shouldStripCacheHeaders,
    rewriteRequestUrl,
    patchResponse,
  };
}

module.exports = { createSpotifyPatcher };
