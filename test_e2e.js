"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const dgram = require("node:dgram");
const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const https = require("node:https");
const path = require("node:path");
const tls = require("node:tls");

const { createDnsServers, isPrivateOrLoopbackIp } = require("./dns_server");
const { createSpotifyPatcher } = require("./sp_patcher");

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
if (process.env.BIND_IP) cfg.bindIp = process.env.BIND_IP;
if (process.env.PUBLIC_IP !== undefined) cfg.publicIp = process.env.PUBLIC_IP;
if (process.env.DNS_PORT) cfg.dnsPort = Number(process.env.DNS_PORT);
if (process.env.DOT_PORT) cfg.dotPort = Number(process.env.DOT_PORT);
if (process.env.HTTPS_PORT) cfg.httpsPort = Number(process.env.HTTPS_PORT);
if (process.env.PORTAL_PORT) cfg.portalPort = Number(process.env.PORTAL_PORT);

const connectIp = cfg.bindIp === "0.0.0.0" ? "127.0.0.1" : cfg.bindIp;
const advertiseIp = (cfg.publicIp && String(cfg.publicIp).trim()) || connectIp;

const caPem = fs.readFileSync(path.join(__dirname, "certs", "ca.crt"));

function buildDnsQuery(name, qtype) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = name.split(".").flatMap((p) => {
    const b = Buffer.from(p, "ascii");
    return [Buffer.from([b.length]), b];
  });
  const tail = Buffer.alloc(5);
  tail[0] = 0;
  tail.writeUInt16BE(qtype, 1);
  tail.writeUInt16BE(1, 3);
  return Buffer.concat([header, ...labels, tail]);
}

function parseDnsSummary(buf) {
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const ancount = buf.readUInt16BE(6);
  const rcode = flags & 0x0f;
  let lastIpv4 = null;
  if (ancount >= 1 && buf.length >= 16) {
    const tail = buf.subarray(buf.length - 4);
    lastIpv4 = `${tail[0]}.${tail[1]}.${tail[2]}.${tail[3]}`;
  }
  return { id, rcode, ancount, lastIpv4 };
}

function udpDnsQuery(host, port, queryBuf) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    const timer = setTimeout(() => {
      sock.close();
      reject(new Error("UDP DNS timeout"));
    }, 4000);
    sock.on("message", (msg) => {
      clearTimeout(timer);
      sock.close();
      resolve(msg);
    });
    sock.send(queryBuf, port, host);
  });
}

function dotDnsQuery(ip, port, servername, queryBuf) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: ip, port, servername, ca: caPem }, () => {
      const framed = Buffer.alloc(2 + queryBuf.length);
      framed.writeUInt16BE(queryBuf.length, 0);
      queryBuf.copy(framed, 2);
      sock.write(framed);
    });
    let acc = Buffer.alloc(0);
    sock.on("data", (c) => {
      acc = Buffer.concat([acc, c]);
      if (acc.length >= 2) {
        const len = acc.readUInt16BE(0);
        if (acc.length >= 2 + len) {
          const resp = acc.subarray(2, 2 + len);
          sock.end();
          resolve(resp);
        }
      }
    });
    sock.on("error", reject);
  });
}

function dohDnsQuery(ip, port, servername, queryBuf) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${servername}:${port}`, {
      ca: caPem,
      createConnection: () =>
        tls.connect({ host: ip, port, servername, ca: caPem, ALPNProtocols: ["h2"] }),
    });
    client.on("error", reject);
    const req = client.request({
      ":method": "POST",
      ":path": "/dns-query",
      ":authority": servername,
      "content-type": "application/dns-message",
      "content-length": queryBuf.length,
    });
    const chunks = [];
    let status = 0;
    req.on("response", (hdrs) => {
      status = hdrs[":status"];
    });
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      client.close();
      resolve({ status, body: Buffer.concat(chunks) });
    });
    req.on("error", (e) => {
      client.close();
      reject(e);
    });
    req.end(queryBuf);
  });
}

function httpsReq({ ip, port, servername, method, reqPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: ip,
        port,
        servername,
        ca: caPem,
        method,
        path: reqPath,
        headers: { host: servername, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
        );
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    }).on("error", reject);
  });
}

async function waitForPortal(url, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpGet(url);
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server failed to start within timeout");
}

function testPatcherUnit() {
  const patcher = createSpotifyPatcher(cfg);

  // A. URL rewrite (iphone -> ipad + :443 strip)
  const rw = patcher.rewriteRequestUrl(
    "https://gew1-spclient.spotify.com:443/artistview/v1/artist/0OdUWJ0sBjDrqHygGUXeCF?platform=iphone&locale=vi",
    "/artistview/v1/artist/0OdUWJ0sBjDrqHygGUXeCF?platform=iphone&locale=vi"
  );
  assert.equal(rw.modified, true);
  assert.ok(rw.pathAndQuery.includes("platform=ipad"), "platform=iphone must become platform=ipad");
  assert.ok(!rw.fullUrl.includes("com:443"), "com:443 must be stripped");
  console.log("[PASS] Unit: spotify-json URL rewrite ->", rw.pathAndQuery);

  // B. Real Protobuf roundtrip for BootstrapResponse and UcsResponseWrapper
  const vendorSrc = fs.readFileSync(path.join(__dirname, "vendor", "spotify-proto.js"), "utf8");
  const schemaMatch = vendorSrc.match(/const spotifyJson\s*=\s*(\{[\s\S]*?\});/);
  assert.ok(schemaMatch, "Could not locate spotifyJson schema in vendor/spotify-proto.js");

  // Trigger one invocation to initialize global.protobuf from vendor bundle, or load cleanly
  const noop = patcher.patchResponse({
    url: "https://spclient.wg.spotify.com/bootstrap/v1/bootstrap",
    method: "POST",
    status: 401,
    bodyBuffer: Buffer.from([1]),
  });
  assert.equal(noop.modified, false);

  // Run vendor protobufjs loader directly on synthetic free-tier BootstrapResponse & UcsResponseWrapper
  const pb = globalThis.protobuf || (() => {
    const m = {};
    new Function("$request", "$response", "$done", "$notification", "console", vendorSrc)(
      { url: "", method: "POST", headers: {} },
      { status: 401, statusCode: 401, body: new Uint8Array(0) },
      () => {},
      { post: () => {} },
      { log: () => {}, warn: () => {}, error: () => {} }
    );
    return globalThis.protobuf;
  })();
  assert.ok(pb, "protobufjs should be initialized");

  const root = pb.Root.fromJSON(JSON.parse(schemaMatch[1]));
  const BootstrapType = root.lookupType("BootstrapResponse");
  const UcsType = root.lookupType("UcsResponseWrapper");
  const AccountAttrsType = root.lookupType("AccountAttributesResponse");
  const ResolveType = root.lookupType("ResolveResponse");

  // B1. Spotify 9.2 GET /nebula/v1/configuration/attributes (root AccountAttributesResponse)
  const freeNebulaRaw = Buffer.from(
    AccountAttrsType.encode({
      accountAttributes: {
        country: { stringValue: "VN" },
        type: { stringValue: "free" },
        product: { stringValue: "free" },
        ads: { boolValue: true },
        "on-demand": { boolValue: false },
        shuffle: { stringValue: "1" },
        "on-demand-trial": { boolValue: true },
        "is-premium-eligible-v12": { boolValue: true },
      },
    }).finish()
  );
  const nebPatched = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/nebula/v1/configuration/attributes",
    pathAndQuery: "/nebula/v1/configuration/attributes",
    method: "GET",
    status: 200,
    bodyBuffer: freeNebulaRaw,
  });
  assert.equal(nebPatched.modified, true);
  assert.equal(nebPatched.kind, "nebula");
  const nebDec = AccountAttrsType.decode(nebPatched.body);
  assert.equal(nebDec.accountAttributes.country.stringValue, "VN");
  assert.equal(nebDec.accountAttributes.type.stringValue, "premium");
  assert.equal(nebDec.accountAttributes.product.stringValue, "premium");
  assert.equal(nebDec.accountAttributes["player-license-v2"].stringValue, "premium");
  assert.equal(nebDec.accountAttributes["on-demand"].boolValue, true);
  assert.equal(nebDec.accountAttributes.unrestricted.boolValue, true);
  assert.equal(nebDec.accountAttributes.ads.boolValue, false);
  assert.equal(nebDec.accountAttributes.shuffle.stringValue, "0");
  assert.equal(nebDec.accountAttributes["on-demand-trial"], undefined);
  assert.equal(nebDec.accountAttributes["is-premium-eligible-v12"], undefined);
  console.log("[PASS] Unit: Spotify 9.2 Nebula AccountAttributesResponse roundtrip (free -> premium)");

  // B2. Spotify 9.2 POST /remote-config-resolver/v3/configuration (ResolveResponse)
  const rcRaw = Buffer.from(
    ResolveType.encode({
      configuration: {
        configurationAssignmentId: "rc-92",
        assignedValues: [
          { propertyId: { scope: "ios-feature-queue", name: "cap_queue" }, boolValue: { value: true } },
          { propertyId: { scope: "core-capping", name: "enable_common_capping" }, boolValue: { value: true } },
          { propertyId: { scope: "ios-feature-adsbase", name: "enable_audio_ads" }, boolValue: { value: true } },
          { propertyId: { scope: "ios-feature-lyrics", name: "keep_me" }, boolValue: { value: true } },
        ],
      },
    }).finish()
  );
  const rcPatched = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/remote-config-resolver/v3/configuration",
    pathAndQuery: "/remote-config-resolver/v3/configuration",
    method: "POST",
    status: 200,
    bodyBuffer: rcRaw,
  });
  assert.equal(rcPatched.modified, true);
  assert.equal(rcPatched.kind, "remote-config");
  const rcDec = ResolveType.decode(rcPatched.body);
  const rcVals = rcDec.configuration.assignedValues;
  assert.ok(!rcVals.some((v) => v.propertyId.scope === "ios-feature-queue"), "ios-feature-queue must be removed");
  assert.ok(!rcVals.some((v) => v.propertyId.name === "enable_common_capping"), "capping must be removed");
  const audioAdsFlag = rcVals.find((v) => v.propertyId.name === "enable_audio_ads");
  assert.equal(audioAdsFlag.boolValue.value, false, "enable_audio_ads must be forced false");
  assert.ok(rcVals.some((v) => v.propertyId.name === "keep_me" && v.boolValue.value === true));
  assert.ok(rcVals.some((v) => v.propertyId.scope === "ios-feature-settings" && v.propertyId.name === "crossfade_enabled" && v.boolValue.value === true));
  console.log("[PASS] Unit: Spotify 9.2 RemoteConfig ResolveResponse roundtrip (capping & ads stripped)");

  // B3. GET /device-capabilities/v1/capabilities (JSON)
  const capRes = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/device-capabilities/v1/capabilities",
    pathAndQuery: "/device-capabilities/v1/capabilities",
    method: "GET",
    status: 200,
    bodyBuffer: Buffer.from(JSON.stringify({ effective_license: "free", supports_hifi: { fully_supported: false } })),
  });
  assert.equal(capRes.modified, true);
  assert.equal(JSON.parse(capRes.body.toString("utf8")).effective_license, "premium");
  console.log("[PASS] Unit: device-capabilities/v1/capabilities JSON patch -> premium");

  // B4. GET /pam-view-service/v1/GetPremiumPlanRow + GetPlanOverview + GetYourPremiumBadge
  const origPlanRow = Buffer.concat([
    Buffer.from([0x1a, 0x0c]), Buffer.from("Spotify Free", "utf8"), // field 3
    Buffer.from([0x22, 0x07]), Buffer.from("#FFFFFF", "utf8"),      // field 4
    Buffer.from([0x30, 0x05]),                                      // field 6: plan_type_id = 5
  ]);
  const rowRes = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/pam-view-service/v1/GetPremiumPlanRow",
    pathAndQuery: "/pam-view-service/v1/GetPremiumPlanRow",
    method: "GET",
    status: 200,
    bodyBuffer: origPlanRow,
  });
  assert.equal(rowRes.modified, true);
  assert.equal(rowRes.kind, "plan-row");
  assert.ok(rowRes.body.includes(Buffer.from("Spotify Premium", "utf8")));
  assert.ok(!rowRes.body.includes(Buffer.from("Spotify Free", "utf8")));
  assert.ok(rowRes.body.includes(Buffer.from([0x30, 0x05])), "field 6 must be preserved");

  const ovRes = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/pam-view-service/v1/GetPlanOverview",
    pathAndQuery: "/pam-view-service/v1/GetPlanOverview",
    method: "GET",
    status: 200,
    bodyBuffer: Buffer.from([0x08, 0x01]),
  });
  assert.equal(ovRes.modified, true);
  assert.ok(ovRes.body.includes(Buffer.from("Spotify Premium", "utf8")));

  const badgeRes = patcher.patchResponse({
    url: "https://gae2-spclient.spotify.com/v1/GetYourPremiumBadge",
    pathAndQuery: "/v1/GetYourPremiumBadge",
    method: "GET",
    status: 200,
    bodyBuffer: Buffer.from([0x08, 0x01]),
  });
  assert.equal(badgeRes.modified, true);
  assert.ok(badgeRes.body.includes(Buffer.from("Premium", "utf8")));
  console.log("[PASS] Unit: GetPremiumPlanRow / GetPlanOverview / GetYourPremiumBadge -> Spotify Premium");

  const freeBootstrapRaw = Buffer.from(
    BootstrapType.encode({
      ucsResponseV0: {
        success: {
          customization: {
            success: {
              accountAttributesSuccess: {
                accountAttributes: {
                  type: { stringValue: "free" },
                  ads: { boolValue: true },
                  "on-demand": { boolValue: false },
                  shuffle: { boolValue: true },
                },
              },
            },
          },
        },
      },
    }).finish()
  );

  const bootPatched = patcher.patchResponse({
    url: "https://spclient.wg.spotify.com/bootstrap/v1/bootstrap",
    method: "POST",
    status: 200,
    bodyBuffer: freeBootstrapRaw,
  });
  assert.equal(bootPatched.modified, true);
  assert.equal(bootPatched.kind, "bootstrap");
  const bootDecoded = BootstrapType.decode(bootPatched.body);
  const bootAttrs = bootDecoded.ucsResponseV0.success.customization.success.accountAttributesSuccess.accountAttributes;
  assert.equal(bootAttrs.type.stringValue, "premium");
  assert.equal(bootAttrs.ads.boolValue, false);
  assert.equal(bootAttrs["on-demand"].boolValue, true);
  assert.equal(bootAttrs.shuffle.stringValue, "0");
  assert.equal(bootAttrs["player-license"].stringValue, "premium");
  console.log("[PASS] Unit: BootstrapResponse protobuf roundtrip (free -> premium, ads=false)");

  const freeUcsRaw = Buffer.from(
    UcsType.encode({
      success: {
        accountAttributesSuccess: {
          accountAttributes: {
            type: { stringValue: "free" },
            ads: { boolValue: true },
          },
        },
      },
    }).finish()
  );

  const ucsPatched = patcher.patchResponse({
    url: "https://gew1-spclient.spotify.com/user-customization-service/v1/customize",
    method: "POST",
    status: 200,
    bodyBuffer: freeUcsRaw,
  });
  assert.equal(ucsPatched.modified, true);
  assert.equal(ucsPatched.kind, "customize");
  const ucsDecoded = UcsType.decode(ucsPatched.body);
  const ucsAttrs = ucsDecoded.success.accountAttributesSuccess.accountAttributes;
  assert.equal(ucsAttrs.type.stringValue, "premium");
  assert.equal(ucsAttrs.ads.boolValue, false);
  assert.equal(ucsAttrs["com.spotify.madprops.use.ucs.product.state"].boolValue, true);
  console.log("[PASS] Unit: UcsResponseWrapper protobuf roundtrip (free -> premium, UCS enabled)");

  // C. Fail-safe on malformed protobuf bytes
  const badRes = patcher.patchResponse({
    url: "https://spclient.wg.spotify.com/bootstrap/v1/bootstrap",
    method: "POST",
    status: 200,
    bodyBuffer: Buffer.from([0xff, 0xff, 0xff, 0xff]),
  });
  assert.equal(badRes.modified, false);
  console.log("[PASS] Unit: Malformed protobuf fail-safe returned unmodified payload");

  // D. Public IP classification
  assert.equal(isPrivateOrLoopbackIp("127.0.0.1"), true);
  assert.equal(isPrivateOrLoopbackIp("::ffff:192.168.1.5"), true);
  assert.equal(isPrivateOrLoopbackIp("100.64.12.34"), true);
  assert.equal(isPrivateOrLoopbackIp("203.0.113.10"), false);
  console.log("[PASS] Unit: isPrivateOrLoopbackIp classifies LAN/Tailscale vs Public IPs");
}

async function testPublicDnsGuardUnit() {
  const pubCfg = {
    ...cfg,
    bindIp: "0.0.0.0",
    publicIp: "203.0.113.55",
    allowPublicRecursiveDns: false,
  };
  const dummyStats = { dnsQueries: 0, dnsHijacked: 0, dnsRefused: 0, upstreamErrors: 0 };
  const dummyTls = {
    key: fs.readFileSync(path.join(__dirname, "certs", "server.key")),
    cert: fs.readFileSync(path.join(__dirname, "certs", "server.crt")),
  };
  const dns = createDnsServers(pubCfg, dummyTls, dummyStats);
  try {
    // Public client querying hijacked spclient -> returns publicIp
    const rHijack = parseDnsSummary(
      await dns.handleWireQuery(buildDnsQuery("spclient.wg.spotify.com", 1), "udp", "198.51.100.7")
    );
    assert.equal(rHijack.rcode, 0);
    assert.equal(rHijack.lastIpv4, "203.0.113.55");

    // Public client querying non-Spotify domain -> REFUSED (RCODE=5) to prevent open resolver abuse
    const rRefused = parseDnsSummary(
      await dns.handleWireQuery(buildDnsQuery("example.com", 1), "udp", "198.51.100.7")
    );
    assert.equal(rRefused.rcode, 5, "Public recursive query for unrelated domain must be REFUSED");
    assert.equal(rRefused.ancount, 0);
    assert.equal(dummyStats.dnsRefused, 1);

    // Public client querying splitMatchDomain (login5.spotify.com) -> forwarded (not REFUSED, not hijacked)
    const rSpBypass = parseDnsSummary(
      await dns.handleWireQuery(buildDnsQuery("login5.spotify.com", 1), "doh", "198.51.100.7")
    );
    assert.equal(rSpBypass.rcode, 0);
    assert.ok(rSpBypass.ancount >= 1);
    assert.notEqual(rSpBypass.lastIpv4, "203.0.113.55");
    console.log("[PASS] Unit: Public DNS guard (spclient -> publicIp, login5 -> forward, example.com -> REFUSED)");
  } finally {
    dns.close();
  }
}

async function run() {
  testPatcherUnit();
  await testPublicDnsGuardUnit();

  const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      BIND_IP: cfg.bindIp,
      PUBLIC_IP: advertiseIp,
      DNS_PORT: String(cfg.dnsPort),
      DOT_PORT: String(cfg.dotPort),
      HTTPS_PORT: String(cfg.httpsPort),
      PORTAL_PORT: String(cfg.portalPort),
    },
  });
  srv.stdout.on("data", (d) => process.stdout.write("[SRV] " + d.toString()));
  srv.stderr.on("data", (d) => process.stderr.write("[SRV-ERR] " + d.toString()));

  try {
    await waitForPortal(`http://${connectIp}:${cfg.portalPort}/status`);

    // 1. UDP/53 Selective DNS Hijack + QUIC/AAAA Suppression + Selective Bypass
    const rWg = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("spclient.wg.spotify.com", 1))
    );
    assert.equal(rWg.rcode, 0);
    assert.equal(rWg.ancount, 1);
    assert.equal(rWg.lastIpv4, advertiseIp);
    console.log("[PASS] UDP/53 A spclient.wg.spotify.com ->", rWg.lastIpv4);

    const rReg = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("gew1-spclient.spotify.com", 1))
    );
    assert.equal(rReg.rcode, 0);
    assert.equal(rReg.ancount, 1);
    assert.equal(rReg.lastIpv4, advertiseIp);
    console.log("[PASS] UDP/53 A gew1-spclient.spotify.com ->", rReg.lastIpv4);

    const rAAAA = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("spclient.wg.spotify.com", 28))
    );
    assert.equal(rAAAA.rcode, 0);
    assert.equal(rAAAA.ancount, 0);
    console.log("[PASS] UDP/53 AAAA spclient.wg.spotify.com -> NOERROR(0)");

    const rHTTPS = parseDnsSummary(
      await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery("gew1-spclient.spotify.com", 65))
    );
    assert.equal(rHTTPS.rcode, 0);
    assert.equal(rHTTPS.ancount, 0);
    console.log("[PASS] UDP/53 HTTPS(65) gew1-spclient.spotify.com -> NOERROR(0) [QUIC killed]");

    // Non-spclient Spotify domains MUST bypass MITM and resolve to real Spotify IPs
    for (const bypassHost of ["login5.spotify.com", "accounts.spotify.com", "ap-gew1.spotify.com"]) {
      const rBypass = parseDnsSummary(
        await udpDnsQuery(connectIp, cfg.dnsPort, buildDnsQuery(bypassHost, 1))
      );
      assert.equal(rBypass.rcode, 0);
      assert.ok(rBypass.ancount >= 1, `${bypassHost} should resolve upstream`);
      assert.notEqual(rBypass.lastIpv4, advertiseIp, `${bypassHost} must NOT be hijacked`);
      console.log(`[PASS] UDP/53 bypass ${bypassHost} -> ${rBypass.lastIpv4}`);
    }

    // 2. DoT (TLS 853)
    const rDot = parseDnsSummary(
      await dotDnsQuery(connectIp, cfg.dotPort, cfg.dnsHostname, buildDnsQuery("guc3-spclient.spotify.com", 1))
    );
    assert.equal(rDot.ancount, 1);
    assert.equal(rDot.lastIpv4, advertiseIp);
    console.log("[PASS] DoT/853 A guc3-spclient.spotify.com ->", rDot.lastIpv4);

    // 3. DoH (HTTP/2 POST /dns-query on 443)
    const rDoh = await dohDnsQuery(
      connectIp,
      cfg.httpsPort,
      cfg.dnsHostname,
      buildDnsQuery("spclient.wg.spotify.com", 1)
    );
    assert.equal(rDoh.status, 200);
    const dohSum = parseDnsSummary(rDoh.body);
    assert.equal(dohSum.lastIpv4, advertiseIp);
    console.log("[PASS] DoH/443 (HTTP/2) A spclient.wg.spotify.com ->", dohSum.lastIpv4);

    // 4a. Direct ad & ondemand-selector block rules on MITM
    const adBlock = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "gae2-spclient.spotify.com",
      method: "POST",
      reqPath: "/ads/v3/ads",
      body: Buffer.alloc(0),
    });
    assert.equal(adBlock.status, 200);
    assert.equal(adBlock.body.length, 0);
    console.log("[PASS] MITM direct block POST gae2-spclient.spotify.com/ads/v3/ads -> 200 (0B)");

    // 4b. Live MITM HTTPS proxy check against spclient.wg.spotify.com & gew1-spclient.spotify.com
    // Unauthenticated POST returns 401 from real Spotify origin; verifies TLS SANs, upstream IP resolution, alt-svc strip & header stripping
    const liveWg = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "spclient.wg.spotify.com",
      method: "POST",
      reqPath: "/bootstrap/v1/bootstrap",
      headers: {
        "if-none-match": '"test-etag"',
        "content-type": "application/x-protobuf",
      },
      body: Buffer.alloc(0),
    });
    assert.ok(liveWg.status >= 400 && liveWg.status < 500, `Expected 4xx from unauth Spotify origin, got ${liveWg.status}`);
    assert.equal(liveWg.headers["alt-svc"], undefined, "alt-svc must be stripped");
    console.log(`[PASS] Live MITM spclient.wg.spotify.com/bootstrap/v1/bootstrap -> HTTP ${liveWg.status}, alt-svc stripped`);

    const liveReg = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "gew1-spclient.spotify.com",
      method: "GET",
      reqPath: "/artistview/v1/artist/0OdUWJ0sBjDrqHygGUXeCF?platform=iphone",
      headers: { "accept-encoding": "gzip" },
    });
    assert.ok(liveReg.status >= 400 && liveReg.status < 500, `Expected 4xx from unauth regional spclient, got ${liveReg.status}`);
    assert.equal(liveReg.headers["alt-svc"], undefined, "alt-svc must be stripped");
    console.log(`[PASS] Live MITM gew1-spclient.spotify.com (*.spotify.com SAN + URL rewrite) -> HTTP ${liveReg.status}`);

    // Unmanaged host guard
    const unman = await httpsReq({
      ip: connectIp,
      port: cfg.httpsPort,
      servername: "login5.spotify.com",
      method: "GET",
      reqPath: "/",
    });
    assert.equal(unman.status, 404);
    console.log("[PASS] MITM unmanaged host guard (login5.spotify.com) -> 404");

    // 5. Setup Portal + .mobileconfig + .module download checks
    const profRes = await httpGet(
      `http://${connectIp}:${cfg.portalPort}/profiles/sp-local-dns-doh.mobileconfig`
    );
    assert.equal(profRes.status, 200);
    assert.equal(profRes.headers["content-type"], "application/x-apple-aspen-config");
    const profXml = profRes.body.toString("utf8");
    assert.ok(profXml.includes("com.apple.dnsSettings.managed"));
    assert.ok(profXml.includes("com.apple.security.root"));
    assert.ok(profXml.includes("<string>spotify.com</string>"));
    console.log("[PASS] Portal /profiles/sp-local-dns-doh.mobileconfig valid");

    const wifiProfRes = await httpGet(
      `http://${connectIp}:${cfg.portalPort}/profiles/sp-local-dns-doh-wifi-only.mobileconfig`
    );
    assert.equal(wifiProfRes.status, 200);
    assert.ok(wifiProfRes.body.toString("utf8").includes("<string>WiFi</string>"));
    console.log("[PASS] Portal /profiles/sp-local-dns-doh-wifi-only.mobileconfig valid");

    const modRes = await httpGet(`http://${connectIp}:${cfg.portalPort}/spotify.module`);
    assert.equal(modRes.status, 200);
    assert.ok(modRes.body.toString("utf8").includes("[Script]"));
    console.log("[PASS] Portal /spotify.module downloadable");

    const statusRes = await httpGet(`http://${connectIp}:${cfg.portalPort}/status`);
    const st = JSON.parse(statusRes.body.toString("utf8"));
    console.log("[PASS] Setup Portal & live stats:", JSON.stringify(st));
    assert.ok(st.cacheHeadersStripped >= 1, "Expected if-none-match stripped counter >= 1");
    assert.ok(st.urlRewritten >= 1, "Expected URL rewrite counter >= 1");
    assert.ok(st.adsBlocked >= 1, "Expected adsBlocked counter >= 1");
    assert.equal(st.upstreamErrors, 0, "Expected 0 upstream errors");

    console.log("\nALL SP-LOCAL-DNS E2E CHECKS PASSED.");
  } finally {
    srv.kill();
  }
}

run().catch((err) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
