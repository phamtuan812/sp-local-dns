"use strict";

const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const https = require("node:https");
const path = require("node:path");
const zlib = require("node:zlib");

const { compileHostMatcher, createDnsServers, createUpstreamResolver, isPrivateOrLoopbackIp } = require("./dns_server");
const { buildPortalHtml } = require("./portal");
const { createSpotifyPatcher } = require("./sp_patcher");

const BASE_DIR = __dirname;
const CONFIG_PATH = path.join(BASE_DIR, "config.json");
const CERTS_DIR = path.join(BASE_DIR, "certs");
const PROFILES_DIR = path.join(BASE_DIR, "profiles");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "alt-svc",
  "http2-settings",
]);

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (process.env.BIND_IP) cfg.bindIp = process.env.BIND_IP;
  if (process.env.PUBLIC_IP !== undefined) cfg.publicIp = process.env.PUBLIC_IP;
  if (process.env.DNS_PORT) cfg.dnsPort = Number(process.env.DNS_PORT);
  if (process.env.DOT_PORT) cfg.dotPort = Number(process.env.DOT_PORT);
  if (process.env.HTTPS_PORT) cfg.httpsPort = Number(process.env.HTTPS_PORT);
  if (process.env.PORTAL_PORT) cfg.portalPort = Number(process.env.PORTAL_PORT);
  if (process.env.ALLOW_PUBLIC_DNS === "1") cfg.allowPublicRecursiveDns = true;
  if (process.env.LOG_ALL === "1" || process.env.DEBUG === "1") {
    cfg.logAllDns = true;
    cfg.logRequests = true;
    cfg.patchOptions = { ...(cfg.patchOptions || {}), debug: true };
  }
  cfg.advertiseIp = (cfg.publicIp && String(cfg.publicIp).trim()) || cfg.bindIp;
  if (!cfg.advertiseIp || cfg.advertiseIp === "0.0.0.0") {
    throw new Error("Set publicIp in config.json (or PUBLIC_IP env) when bindIp is 0.0.0.0");
  }
  return cfg;
}

function readStream(stream, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error(`Payload exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function decompressBody(buf, encoding) {
  const enc = String(encoding || "").toLowerCase().trim();
  if (!enc || enc === "identity") return buf;
  if (enc === "gzip" || enc === "x-gzip") return zlib.gunzipSync(buf);
  if (enc === "br") return zlib.brotliDecompressSync(buf);
  if (enc === "deflate") {
    try {
      return zlib.inflateSync(buf);
    } catch {
      return zlib.inflateRawSync(buf);
    }
  }
  return buf;
}

function sanitizeResponseHeaders(rawHeaders, isHttp2) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith(":")) continue;
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (isHttp2 && lower === "host") continue;
    out[lower] = v;
  }
  return out;
}

function sanitizeRequestHeaders(rawHeaders, host, clampEncoding) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith(":")) continue;
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === "content-length") continue;
    out[lower] = v;
  }
  out.host = host;
  if (clampEncoding) {
    out["accept-encoding"] = "gzip, deflate, br";
  }
  return out;
}

function getRequestHost(req) {
  const raw = req.headers[":authority"] || req.headers.host || "";
  return String(raw).split(":")[0].toLowerCase();
}

function isRetryableSocketError(err) {
  if (!err) return false;
  return (
    err.code === "ECONNRESET" ||
    err.code === "EPIPE" ||
    err.code === "ETIMEDOUT" ||
    /socket hang up/i.test(String(err.message || ""))
  );
}

async function main() {
  const cfg = loadConfig();

  const keyPath = path.join(CERTS_DIR, "server.key");
  const crtPath = path.join(CERTS_DIR, "server.crt");
  if (!fs.existsSync(keyPath) || !fs.existsSync(crtPath)) {
    console.error("[FATAL] Missing certs/server.key or certs/server.crt. Run: python gen_certs.py");
    process.exit(1);
  }

  const tlsOptions = {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(crtPath),
  };

  const stats = {
    startedAt: new Date().toISOString(),
    dnsQueries: 0,
    dnsHijacked: 0,
    dnsRefused: 0,
    dohQueries: 0,
    protoPatched: 0,
    nebulaPatched: 0,
    remoteConfigPatched: 0,
    bootstrapPatched: 0,
    customizePatched: 0,
    adsBlocked: 0,
    urlRewritten: 0,
    cacheHeadersStripped: 0,
    proxiedRequests: 0,
    upstreamErrors: 0,
  };

  const patcher = createSpotifyPatcher(cfg);
  const resolveRealIPv4 = createUpstreamResolver(cfg.upstreamDns);
  const dns = createDnsServers(cfg, tlsOptions, stats);
  const isManagedHost = compileHostMatcher(cfg, false);

  const upstreamAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 5_000,
    maxSockets: 128,
    maxFreeSockets: 16,
    scheduling: "lifo",
  });

  // MITM HTTPS + HTTP/2 + DoH server on port 443
  const mitmServer = http2.createSecureServer(
    {
      ...tlsOptions,
      allowHTTP1: true,
    },
    async (req, res) => {
      const isH2 = req.httpVersionMajor >= 2;
      const host = getRequestHost(req);
      const reqPath = req.url || "/";

      // 1. DoH endpoint (/dns-query)
      if (
        (host === cfg.dnsHostname.toLowerCase() ||
          host === cfg.advertiseIp ||
          host === cfg.bindIp ||
          host === "127.0.0.1" ||
          host === "localhost") &&
        reqPath.startsWith("/dns-query")
      ) {
        try {
          stats.dohQueries++;
          let wireQuery = null;
          if (req.method === "POST") {
            wireQuery = await readStream(req, 4096);
          } else if (req.method === "GET") {
            const u = new URL(reqPath, `https://${host}`);
            const dnsParam = u.searchParams.get("dns");
            if (dnsParam) {
              wireQuery = Buffer.from(dnsParam, "base64url");
            }
          }
          if (!wireQuery || wireQuery.length < 12) {
            res.writeHead(400, { "content-type": "text/plain" });
            res.end("Bad DNS query");
            return;
          }
          const remoteIp = req.socket?.remoteAddress || "";
          const wireResp = await dns.handleWireQuery(wireQuery, "doh", remoteIp);
          res.writeHead(200, {
            "content-type": "application/dns-message",
            "content-length": String(wireResp.length),
            "cache-control": "no-store",
          });
          res.end(wireResp);
        } catch (err) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end(err.message);
        }
        return;
      }

      // Guard: only proxy managed Spotify spclient hosts
      if (!isManagedHost(host)) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`SP-Local-DNS: host not managed (${host})`);
        return;
      }

      // 2. Direct ad / upsell / ondemand-selector / trial block rules
      const blocked = patcher.matchBlockedAd(reqPath);
      if (blocked) {
        stats.adsBlocked++;
        if (cfg.logRequests) {
          console.log(`[BLOCK/ad] ${req.method} ${host}${reqPath.split("?")[0]}`);
        }
        const bodyBuf = Buffer.from(blocked.body, "utf8");
        res.writeHead(200, {
          "content-type": blocked.ct,
          "content-length": String(bodyBuf.length),
        });
        res.end(bodyBuf);
        return;
      }

      stats.proxiedRequests++;

      // 3. Optional request URL rewrite (artistview / album-entity-view: iphone -> ipad)
      let forwardPath = reqPath;
      let fullUrl = `https://${host}${reqPath}`;
      if (patcher.isRewritableUrlPath(reqPath)) {
        const rw = patcher.rewriteRequestUrl(fullUrl, reqPath);
        if (rw.modified) {
          forwardPath = rw.pathAndQuery;
          fullUrl = rw.fullUrl;
          stats.urlRewritten++;
          if (cfg.logRequests) {
            console.log(`[REWRITE/url] ${req.method} ${host}${reqPath.split("?")[0]} (iphone->ipad)`);
          }
        }
      }

      const shouldPatch = patcher.isPatchableResponse(req.method, forwardPath);

      try {
        const reqBody =
          req.method === "GET" || req.method === "HEAD"
            ? Buffer.alloc(0)
            : await readStream(req);

        const upstreamIp = await resolveRealIPv4(host);
        const outHeaders = sanitizeRequestHeaders(req.headers, host, shouldPatch);

        // 4. Strip conditional cache headers on nebula/remote-config/bootstrap/customize to prevent 304
        if (patcher.shouldStripCacheHeaders(forwardPath)) {
          let stripped = false;
          if ("if-none-match" in outHeaders) {
            delete outHeaders["if-none-match"];
            stripped = true;
          }
          if ("if-modified-since" in outHeaders) {
            delete outHeaders["if-modified-since"];
            stripped = true;
          }
          if (stripped) {
            stats.cacheHeadersStripped++;
            if (cfg.logRequests) {
              console.log(`[HDR/strip] ${req.method} ${host}${forwardPath.split("?")[0]} (no-304)`);
            }
          }
        }

        if (reqBody.length > 0) {
          outHeaders["content-length"] = String(reqBody.length);
        }

        const dispatchUpstream = (attempt) => {
          let responseStarted = false;
          const upReq = https.request(
            {
              host: upstreamIp,
              port: 443,
              servername: host,
              agent: attempt === 0 ? upstreamAgent : false,
              method: req.method,
              path: forwardPath,
              headers: outHeaders,
              rejectUnauthorized: true,
              timeout: 25_000,
            },
            async (upRes) => {
              responseStarted = true;
              try {
                if (!shouldPatch) {
                  const statusCode = upRes.statusCode || 200;
                  if (cfg.logRequests) {
                    console.log(`[PROXY] ${req.method} ${host}${forwardPath.split("?")[0]} -> ${statusCode}`);
                  }
                  const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
                  res.writeHead(statusCode, cleanHdrs);
                  upRes.pipe(res);
                  return;
                }

                const rawBody = await readStream(upRes);
                const statusCode = upRes.statusCode || 200;
                const contentEncoding = upRes.headers["content-encoding"] || "";
                let decodedBody = rawBody;
                let canRecompress = true;

                try {
                  decodedBody = decompressBody(rawBody, contentEncoding);
                } catch (deErr) {
                  canRecompress = false;
                  console.error(`[DECOMPRESS] ${forwardPath.slice(0, 60)}: ${deErr.message}`);
                }

                let patchRes = { modified: false, body: decodedBody, engine: "skip", kind: "none" };
                if (canRecompress && statusCode === 200) {
                  patchRes = patcher.patchResponse({
                    url: fullUrl,
                    pathAndQuery: forwardPath,
                    method: req.method,
                    status: statusCode,
                    bodyBuffer: decodedBody,
                  });
                }

                const cleanHdrs = sanitizeResponseHeaders(upRes.headers, isH2);
                let finalBody = rawBody;

                if (patchRes.modified) {
                  stats.protoPatched++;
                  if (patchRes.kind === "nebula") stats.nebulaPatched++;
                  if (patchRes.kind === "remote-config") stats.remoteConfigPatched++;
                  if (patchRes.kind === "bootstrap") stats.bootstrapPatched++;
                  if (patchRes.kind === "customize") stats.customizePatched++;

                  // Strip ETag / Last-Modified from patched config responses so iOS does not cache stale validators
                  delete cleanHdrs["etag"];
                  delete cleanHdrs["last-modified"];

                  const clientAcceptEnc = String(req.headers["accept-encoding"] || "").toLowerCase();
                  if (clientAcceptEnc.includes("gzip")) {
                    finalBody = zlib.gzipSync(patchRes.body);
                    cleanHdrs["content-encoding"] = "gzip";
                  } else {
                    finalBody = patchRes.body;
                    delete cleanHdrs["content-encoding"];
                  }
                  cleanHdrs["content-length"] = String(finalBody.length);
                  if (cfg.logRequests) {
                    console.log(
                      `[PATCH/${patchRes.kind}] ${req.method} ${host}${forwardPath.split("?")[0]} ${decodedBody.length}B -> ${patchRes.body.length}B`
                    );
                  }
                } else {
                  cleanHdrs["content-length"] = String(finalBody.length);
                  if (cfg.logRequests) {
                    console.log(
                      `[PASS/${patchRes.engine}] ${req.method} ${host}${forwardPath.split("?")[0]} status=${statusCode} (${rawBody.length}B)`
                    );
                  }
                }

                if (!res.headersSent) {
                  res.writeHead(statusCode, cleanHdrs);
                }
                res.end(finalBody);
              } catch (innerErr) {
                stats.upstreamErrors++;
                console.error(`[RESP-ERR] ${host}${forwardPath.slice(0, 60)}: ${innerErr.message}`);
                if (!res.headersSent) {
                  res.writeHead(502, { "content-type": "text/plain" });
                }
                if (!res.writableEnded) res.end("Bad Gateway");
              }
            }
          );

          upReq.on("timeout", () => {
            upReq.destroy(new Error("Upstream request timeout"));
          });

          upReq.on("error", (err) => {
            if (res.destroyed || req.destroyed) return;
            // Retry once on stale keep-alive socket hang up before any bytes were sent
            if (attempt === 0 && !responseStarted && !res.headersSent && isRetryableSocketError(err)) {
              dispatchUpstream(1);
              return;
            }
            stats.upstreamErrors++;
            console.error(`[UPSTREAM-ERR] ${host}${forwardPath.slice(0, 60)}: ${err.message}`);
            if (!res.headersSent) {
              res.writeHead(502, { "content-type": "text/plain" });
            }
            if (!res.writableEnded) res.end("Upstream error");
          });

          res.on("close", () => {
            if (!res.writableEnded) upReq.destroy();
          });

          if (reqBody.length > 0) upReq.write(reqBody);
          upReq.end();
        };

        dispatchUpstream(0);
      } catch (err) {
        stats.upstreamErrors++;
        console.error(`[PROXY-ERR] ${host}${forwardPath.slice(0, 60)}: ${err.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "text/plain" });
        }
        if (!res.writableEnded) res.end("Proxy error");
      }
    }
  );

  mitmServer.on("tlsClientError", (err, sock) => {
    if (cfg.logRequests || cfg.patchOptions?.debug) {
      const remote = sock?.remoteAddress || "unknown";
      console.error(`[TLS-ERR] ${remote}: ${err.message}`);
    }
  });

  // Setup & Profile Download Portal
  const portalServer = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0];

    if (reqPath === "/" || reqPath === "/index.html") {
      const html = buildPortalHtml(cfg, stats);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (reqPath === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(stats, null, 2));
      return;
    }

    if (reqPath.startsWith("/profiles/")) {
      const file = path.basename(reqPath);
      const full = path.join(PROFILES_DIR, file);
      if (file.endsWith(".mobileconfig") && fs.existsSync(full)) {
        res.writeHead(200, {
          "content-type": "application/x-apple-aspen-config",
          "content-disposition": `attachment; filename="${file}"`,
        });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    if (reqPath === "/certs/ca.crt" || reqPath === "/certs/ca.der") {
      const file = path.basename(reqPath);
      const full = path.join(CERTS_DIR, file);
      if (fs.existsSync(full)) {
        res.writeHead(200, {
          "content-type": "application/x-x509-ca-cert",
          "content-disposition": `attachment; filename="sp-local-dns-${file}"`,
        });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    if (reqPath === "/spotify.module") {
      const modPath = path.join(BASE_DIR, "spotify.module");
      if (fs.existsSync(modPath)) {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": 'attachment; filename="spotify.module"',
        });
        fs.createReadStream(modPath).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  });

  await dns.start();
  await new Promise((res, rej) => {
    mitmServer.once("error", rej);
    mitmServer.listen(cfg.httpsPort, cfg.bindIp, () => {
      mitmServer.off("error", rej);
      res();
    });
  });
  await new Promise((res, rej) => {
    portalServer.once("error", rej);
    portalServer.listen(cfg.portalPort, cfg.bindIp, () => {
      portalServer.off("error", rej);
      res();
    });
  });

  const hijackSummary = [
    ...(cfg.hijackDomains || []),
    ...(cfg.hijackPatterns || []).map((p) => `/${p}/`),
  ].join(", ");

  const isPublicAdvertise = !isPrivateOrLoopbackIp(cfg.advertiseIp);
  console.log("=========================================================");
  console.log("  SP-Local-DNS (LAN + Public Split-DNS Spotify Server)");
  console.log("=========================================================");
  console.log(`  Bind IP      : ${cfg.bindIp}`);
  console.log(`  Advertise IP : ${cfg.advertiseIp}${isPublicAdvertise ? " (Public)" : " (LAN/Private)"}`);
  console.log(`  DNS UDP/TCP  : ${cfg.bindIp}:${cfg.dnsPort} (public recursive=${cfg.allowPublicRecursiveDns ? "ON" : "REFUSED"})`);
  console.log(`  DNS over TLS : ${cfg.bindIp}:${cfg.dotPort} (${cfg.dnsHostname})`);
  console.log(`  DoH / MITM   : https://${cfg.advertiseIp}:${cfg.httpsPort} (H2 + H1)`);
  console.log(`  Setup Portal : http://${cfg.advertiseIp}:${cfg.portalPort}`);
  console.log(`  Hijacked     : ${hijackSummary}`);
  console.log(`  Upstream DNS : ${cfg.upstreamDns.join(", ")}`);
  console.log("=========================================================");

  function shutdown() {
    console.log("\n[SHUTDOWN] Closing servers...");
    dns.close();
    try { mitmServer.close(); } catch {}
    try { portalServer.close(); } catch {}
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`[FATAL] ${err.stack || err.message}`);
  process.exit(1);
});
