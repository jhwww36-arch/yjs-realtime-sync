import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { Server as HocuspocusServer } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import { extractBearerToken, verifyToken } from "./auth.mjs";
import { isValidDocName } from "./path-utils.mjs";
import { SqliteYjsStore } from "./sqlite-store.mjs";
import { BlobStore } from "./blobs.mjs";
import { OneWayMirrorExporter } from "./exporter.mjs";
import { RuntimeSettingsStore } from "./settings-store.mjs";

const execFileAsync = promisify(execFile);
const PROTOCOL_VERSION = "v1";
const SERVER_VERSION = "1.1.0";
const MAX_JSON_BODY_BYTES = 64 * 1024;
const WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
const SESSION_COOKIE_NAME = "yjs_admin_session";
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const SAFE_HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function extractHostname(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    return u.hostname.toLowerCase();
  } catch {
    return "";
  }
}

let cachedPublicIp = { ip: "", fetchedAt: 0 };
async function detectPublicIpv4() {
  if (cachedPublicIp.ip && Date.now() - cachedPublicIp.fetchedAt < 10 * 60_000) {
    return cachedPublicIp.ip;
  }
  const endpoints = ["https://api.ipify.org", "https://ipv4.icanhazip.com"];
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (IPV4_RE.test(text)) {
        cachedPublicIp = { ip: text, fetchedAt: Date.now() };
        return text;
      }
    } catch {}
  }
  return cachedPublicIp.ip || "";
}

let cachedAdminHtml = null;
function loadAdminHtml() {
  if (cachedAdminHtml !== null) return cachedAdminHtml;
  try {
    const htmlPath = new URL("./admin-ui.html", import.meta.url);
    cachedAdminHtml = fs.readFileSync(htmlPath, "utf8");
  } catch {
    cachedAdminHtml = "<!doctype html><html><body><h1>obsidian-yjs-sync</h1></body></html>";
  }
  return cachedAdminHtml;
}

function parseCookies(req) {
  const header = req.headers?.cookie || "";
  const out = {};
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return proto === "https" || Boolean(req.socket?.encrypted);
}

function buildSessionCookie(req, token, maxAgeSec = 7 * 24 * 60 * 60) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) parts.push("Secure");
  return parts.join("; ");
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html, "utf8"),
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  });
  res.end(html);
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        req.pause();
        reject(Object.assign(new Error("JSON request body too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(Object.assign(new Error("JSON body must be an object"), { status: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });
    req.on("aborted", () => {
      if (!aborted) {
        aborted = true;
        reject(Object.assign(new Error("Client aborted request"), { status: 499 }));
      }
    });
    req.on("error", (err) => {
      if (!aborted) {
        aborted = true;
        reject(err);
      }
    });
  });
}

export function createSyncServer(config = {}) {
  const dataDir = config.dataDir || path.resolve("./data");
  const settings = new RuntimeSettingsStore(dataDir, {
    tokens: config.tokens,
    adminUsername: config.adminUsername,
    adminPassword: config.adminPassword,
    publicUrl: config.publicUrl,
    maxBlobMb: config.maxBlobMb,
    maxTotalBlobGb: config.maxTotalBlobGb,
    exportIntervalMinutes: config.exportIntervalMinutes,
    exportIncludeBlobs: config.exportIncludeBlobs,
    gitBackupEnabled: config.gitBackupEnabled,
    gitRemote: config.gitRemote,
    gitBranch: config.gitBranch,
    gitSshKeyPath: config.gitSshKeyPath,
    setupCode: config.setupCode,
  });

  const rt = settings.getRuntimeValues();
  const store = new SqliteYjsStore(dataDir);
  const blobs = new BlobStore(dataDir, {
    maxFileBytes: config.maxBlobBytes ?? rt.maxBlobBytes,
    maxTotalBytes: config.maxTotalBlobBytes ?? rt.maxTotalBlobBytes,
    chunkTtlMs: config.chunkTtlMs,
  });
  const exporter = new OneWayMirrorExporter(store, blobs, {
    exportDir: config.exportDir || path.join(dataDir, "mirror"),
    includeBlobs: rt.exportIncludeBlobs,
    gitEnabled: rt.gitBackupEnabled,
    gitRemote: rt.gitRemote,
    gitBranch: rt.gitBranch,
    sshKeyPath: rt.gitSshKeyPath,
  });

  const startedAt = Date.now();
  const maxActiveDocs = Number(config.maxActiveDocs || 100);
  let exportTimer = null;
  let initialExportTimeout = null;

  const isSyncTokenAuthorized = (token) => {
    const allowed = settings.getAllowedTokens();
    return allowed.length > 0 && verifyToken(token, allowed);
  };

  const isAdminSessionAuthorized = (req) => {
    const cookies = parseCookies(req);
    const cookieTok = cookies[SESSION_COOKIE_NAME] || "";
    if (cookieTok && settings.verifySessionToken(cookieTok)) return true;
    const headerTok = String(req.headers["x-admin-session"] || "").trim();
    if (headerTok && settings.verifySessionToken(headerTok)) return true;
    return false;
  };

  const rescheduleExportTimer = (runInitial = false) => {
    if (exportTimer) {
      clearInterval(exportTimer);
      exportTimer = null;
    }
    if (initialExportTimeout) {
      clearTimeout(initialExportTimeout);
      initialExportTimeout = null;
    }
    if (!config.enableAutoExport) return;
    const mins = settings.getRuntimeValues().exportIntervalMinutes;
    if (mins > 0) {
      const triggerExport = () => {
        void exporter.runOnce().catch(() => {});
      };
      if (runInitial) {
        initialExportTimeout = setTimeout(triggerExport, 30_000);
        initialExportTimeout.unref();
      }
      exportTimer = setInterval(triggerExport, mins * 60_000);
      exportTimer.unref();
    }
  };

  const applyRuntimeSettings = () => {
    const cur = settings.getRuntimeValues();
    blobs.setLimits({
      maxFileBytes: cur.maxBlobBytes,
      maxTotalBytes: cur.maxTotalBlobBytes,
    });
    exporter.updateConfig({
      includeBlobs: cur.exportIncludeBlobs,
      gitEnabled: cur.gitBackupEnabled,
      gitRemote: cur.gitRemote,
      gitBranch: cur.gitBranch,
      sshKeyPath: cur.gitSshKeyPath,
    });
    rescheduleExportTimer(false);
  };

  const sweepTimer = setInterval(() => {
    blobs.sweepStaleChunks();
  }, 15 * 60_000);
  sweepTimer.unref();

  rescheduleExportTimer(true);

  const hocuspocus = HocuspocusServer.configure({
    name: "obsidian-yjs-sync",
    debounce: Number(config.debounceMs || 3000),
    maxDebounce: Number(config.maxDebounceMs || 15000),
    quiet: Boolean(config.quiet),
    unloadImmediately: true,
    extensions: [
      new Database({
        fetch: async ({ documentName }) => {
          return store.fetch(documentName);
        },
        store: async ({ documentName, state }) => {
          store.store(documentName, state);
        },
      }),
    ],
    async onAuthenticate({ token, documentName }) {
      if (!isValidDocName(documentName)) {
        throw new Error("Invalid document name");
      }
      if (!isSyncTokenAuthorized(token)) {
        throw new Error("Unauthorized");
      }
      return { authenticated: true, protocolVersion: PROTOCOL_VERSION };
    },
    async onLoadDocument() {
      if (hocuspocus.documents.size > maxActiveDocs) {
        console.warn(
          `[obsidian-yjs-sync] active docs (${hocuspocus.documents.size}) exceeded soft cap (${maxActiveDocs})`
        );
      }
    },
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Number(config.wsMaxPayloadBytes || WS_MAX_PAYLOAD_BYTES),
  });

  const httpServer = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    // 1. Public Web Management Console shell (zero secrets embedded)
    if (req.method === "GET" && (pathname === "/" || pathname === "/admin")) {
      return sendHtml(res, 200, loadAdminHtml());
    }

    // 2. Public health check & bootstrap status
    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      return sendJson(res, 200, {
        ok: true,
        service: "obsidian-yjs-sync",
        version: SERVER_VERSION,
        protocol: PROTOCOL_VERSION,
        configured: settings.isConfigured(),
        hasAdminAccount: settings.hasAdminAccount(),
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
    }

    if (req.method === "GET" && pathname === "/admin/api/bootstrap") {
      return sendJson(res, 200, {
        ok: true,
        version: SERVER_VERSION,
        protocol: PROTOCOL_VERSION,
        configured: settings.isConfigured(),
        hasAdminAccount: settings.hasAdminAccount(),
        authenticated: isAdminSessionAuthorized(req),
      });
    }

    // 3. First-Run Admin Account Registration (ONLY enabled before admin account exists)
    if (req.method === "POST" && (pathname === "/admin/api/register" || pathname === "/admin/api/setup")) {
      try {
        const body = await readJsonBody(req);
        const result = settings.registerAdminAccount(body);
        applyRuntimeSettings();
        return sendJson(
          res,
          201,
          { ok: true, token: result.token, config: result.config },
          { "Set-Cookie": buildSessionCookie(req, result.sessionToken) }
        );
      } catch (err) {
        const status = err?.status || 500;
        return sendJson(res, status, { error: String(err?.message || err) });
      }
    }

    // 4. Admin Account Login / Logout (separate username + password, NOT sync token!)
    if (req.method === "POST" && pathname === "/admin/api/login") {
      try {
        const body = await readJsonBody(req);
        const result = settings.loginAdmin(body);
        return sendJson(
          res,
          200,
          { ok: true, config: result.config },
          { "Set-Cookie": buildSessionCookie(req, result.sessionToken) }
        );
      } catch (err) {
        const status = err?.status || 500;
        return sendJson(res, status, { error: String(err?.message || err) });
      }
    }

    if (req.method === "POST" && pathname === "/admin/api/logout") {
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": buildSessionCookie(req, "", 0) }
      );
    }

    const adminAuthed = isAdminSessionAuthorized(req);
    const syncTokenAuthed = isSyncTokenAuthorized(extractBearerToken(req));

    // 5. Admin Console APIs (strictly require Admin Account session cookie)
    if (pathname.startsWith("/admin/api/")) {
      if (!adminAuthed) {
        return sendJson(res, 401, { error: "Admin login required" });
      }
      try {
        if (req.method === "GET" && pathname === "/admin/api/config") {
          return sendJson(res, 200, { ok: true, config: settings.getAdminConfig() });
        }

        if (req.method === "PUT" && pathname === "/admin/api/config") {
          const body = await readJsonBody(req);
          const updated = settings.updateConfig(body);
          applyRuntimeSettings();
          return sendJson(res, 200, { ok: true, config: updated });
        }

        if (req.method === "PUT" && pathname === "/admin/api/password") {
          const body = await readJsonBody(req);
          const result = settings.changeAdminPassword(body);
          return sendJson(
            res,
            200,
            { ok: true, config: result.config },
            { "Set-Cookie": buildSessionCookie(req, result.sessionToken) }
          );
        }

        if (req.method === "POST" && pathname === "/admin/api/tokens") {
          const body = await readJsonBody(req);
          const result = settings.addToken(body.token);
          return sendJson(res, 201, { ok: true, ...result });
        }

        if (req.method === "DELETE" && pathname.startsWith("/admin/api/tokens/")) {
          const idxStr = pathname.slice("/admin/api/tokens/".length);
          const updated = settings.removeToken(idxStr);
          return sendJson(res, 200, { ok: true, config: updated });
        }

        if (req.method === "POST" && pathname === "/admin/api/ssh-key/generate") {
          const keysDir = path.join(dataDir, "keys");
          fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
          const keyPath = path.join(keysDir, "deploy_key");
          const pubPath = `${keyPath}.pub`;
          if (!fs.existsSync(keyPath)) {
            await execFileAsync("ssh-keygen", [
              "-t",
              "ed25519",
              "-N",
              "",
              "-C",
              "obsidian-yjs-sync-backup",
              "-f",
              keyPath,
            ]);
            try {
              fs.chmodSync(keyPath, 0o600);
            } catch {}
          }
          const publicKey = fs.existsSync(pubPath) ? fs.readFileSync(pubPath, "utf8").trim() : "";
          const updated = settings.updateConfig({ gitSshKeyPath: keyPath });
          applyRuntimeSettings();
          return sendJson(res, 200, { ok: true, keyPath, publicKey, config: updated });
        }

        if (req.method === "POST" && pathname === "/admin/api/blobs/sweep") {
          const swept = blobs.sweepStaleChunks(0);
          return sendJson(res, 200, { ok: true, swept, blobs: blobs.getStats() });
        }

        if (req.method === "GET" && pathname === "/admin/api/domain/info") {
          const serverIp = await detectPublicIpv4();
          const freeSubdomain = serverIp ? `${serverIp.replace(/\./g, "-")}.sslip.io` : "";
          return sendJson(res, 200, { ok: true, serverIp, freeSubdomain });
        }

        if (req.method === "POST" && pathname === "/admin/api/domain/check") {
          const body = await readJsonBody(req);
          const hostname = extractHostname(body.domain || settings.getRuntimeValues().publicUrl);
          if (!hostname || !SAFE_HOSTNAME_RE.test(hostname)) {
            return sendJson(res, 400, { error: "Invalid domain name" });
          }
          const serverIp = String(body.expectedIp || "").trim() || (await detectPublicIpv4());
          let resolvedIps = [];
          try {
            resolvedIps = await dns.resolve4(hostname);
          } catch {}
          const matched = Boolean(serverIp && resolvedIps.includes(serverIp));
          return sendJson(res, 200, { ok: true, hostname, serverIp, resolvedIps, matched });
        }

        return sendJson(res, 404, { error: "Not found" });
      } catch (err) {
        const status = err?.status || 500;
        return sendJson(res, status, { error: String(err?.message || err) });
      }
    }

    // 6. Status & Export (accessible to both Admin Console session and Obsidian Plugin Bearer token)
    if (pathname === "/status" || pathname === "/admin/export") {
      if (!adminAuthed && !syncTokenAuthed) {
        return sendJson(res, 401, {
          error: settings.isConfigured() ? "Unauthorized" : "Server not configured yet",
        });
      }
      try {
        if (req.method === "GET" && pathname === "/status") {
          const mem = process.memoryUsage();
          return sendJson(res, 200, {
            ok: true,
            version: SERVER_VERSION,
            protocol: PROTOCOL_VERSION,
            publicUrl: settings.getRuntimeValues().publicUrl,
            uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
            activeDocsInMemory: hocuspocus.documents.size,
            memoryRssMB: Math.round(mem.rss / 1024 / 1024),
            store: store.getStats(),
            blobs: blobs.getStats(),
            exporter: exporter.getStatus(),
          });
        }
        if (req.method === "POST" && pathname === "/admin/export") {
          const stats = await exporter.runOnce();
          return sendJson(res, 200, { ok: true, stats });
        }
      } catch (err) {
        const status = err?.status || 500;
        return sendJson(res, status, { error: String(err?.message || err) });
      }
    }

    // 7. Blob APIs (strictly require Obsidian Sync Bearer token)
    if (!syncTokenAuthed) {
      return sendJson(res, 401, {
        error: settings.isConfigured() ? "Unauthorized" : "Server not configured yet",
      });
    }

    try {
      if (pathname.startsWith("/blobs/")) {
        const rest = pathname.slice("/blobs/".length);
        const parts = rest.split("/");
        const hash = (parts[0] || "").toLowerCase();
        if (!blobs.isValidHash(hash)) {
          return sendJson(res, 400, { error: "Invalid SHA-256 hash" });
        }

        if (parts.length === 3 && parts[1] === "chunk" && req.method === "PUT") {
          const result = await blobs.putChunkFromStream(hash, parts[2], req);
          return sendJson(res, 200, result);
        }

        if (parts.length === 2 && parts[1] === "commit" && req.method === "POST") {
          const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
          const result = await blobs.commitChunks(hash, body.totalChunks);
          return sendJson(res, result.deduplicated ? 200 : 201, result);
        }

        if (parts.length === 1 && req.method === "HEAD") {
          const stat = blobs.stat(hash);
          if (!stat) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            "Content-Length": stat.size,
            "Cache-Control": "public, max-age=31536000, immutable",
            ETag: `"${hash}"`,
          });
          res.end();
          return;
        }

        if (parts.length === 1 && req.method === "GET") {
          const stat = blobs.stat(hash);
          if (!stat) {
            return sendJson(res, 404, { error: "Blob not found" });
          }
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": stat.size,
            "Cache-Control": "public, max-age=31536000, immutable",
            ETag: `"${hash}"`,
          });
          const stream = blobs.createReadStream(hash);
          stream.on("error", (err) => {
            console.error("[obsidian-yjs-sync] blob read stream error:", err?.message || err);
            if (!res.headersSent) {
              sendJson(res, 500, { error: "Failed to read blob" });
            } else {
              res.destroy();
            }
          });
          res.on("close", () => {
            if (!stream.destroyed) stream.destroy();
          });
          stream.pipe(res);
          return;
        }

        if (parts.length === 1 && req.method === "PUT") {
          const result = await blobs.putFromStream(hash, req);
          return sendJson(res, result.deduplicated ? 200 : 201, result);
        }
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = err?.status || 500;
      const closeHeader = status === 413 || status === 507 ? { Connection: "close" } : {};
      return sendJson(res, status, { error: String(err?.message || err) }, closeHeader);
    }
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    if (pathname !== "/ws" && pathname !== "/") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.setMaxListeners(0);
      hocuspocus.handleConnection(ws, req);
    });
  });

  return {
    httpServer,
    wss,
    hocuspocus,
    store,
    blobs,
    exporter,
    settings,
    async close() {
      if (exportTimer) clearInterval(exportTimer);
      if (initialExportTimeout) clearTimeout(initialExportTimeout);
      clearInterval(sweepTimer);
      await hocuspocus.destroy();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise((resolve) => wss.close(resolve));
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
      await new Promise((resolve) => httpServer.close(resolve));
      store.close();
    },
  };
}

// Direct CLI entrypoint
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isMain) {
  const port = Number(process.env.PORT || "3200");
  const dataDir = process.env.DATA_DIR || path.resolve("./data");
  const tokens = process.env.SYNC_TOKENS || process.env.SYNC_TOKEN || "";

  const app = createSyncServer({
    dataDir,
    tokens,
    adminPassword: process.env.ADMIN_PASSWORD || "",
    publicUrl: process.env.PUBLIC_URL || "",
    exportDir: process.env.EXPORT_DIR || path.join(dataDir, "mirror"),
    exportIntervalMinutes: Number(process.env.EXPORT_INTERVAL_MINUTES ?? "15"),
    exportIncludeBlobs: process.env.EXPORT_INCLUDE_BLOBS === "true",
    gitBackupEnabled: process.env.GIT_BACKUP_ENABLED === "true",
    gitRemote: process.env.GIT_REMOTE || "",
    gitBranch: process.env.GIT_BRANCH || "main",
    gitSshKeyPath: process.env.GIT_SSH_KEY_PATH || "",
    maxBlobMb: Number(process.env.MAX_BLOB_MB || "50"),
    maxTotalBlobGb: Number(process.env.MAX_TOTAL_BLOB_GB || "15"),
    setupCode: process.env.SETUP_CODE || "",
    enableAutoExport: true,
  });

  app.httpServer.listen(port, "0.0.0.0", () => {
    console.log(
      `[obsidian-yjs-sync] v${SERVER_VERSION} listening on 0.0.0.0:${port}, dataDir=${dataDir}`
    );
    if (!app.settings.hasAdminAccount()) {
      console.log("====================================================================");
      console.log("  WEB CONSOLE ADMIN REGISTRATION REQUIRED");
      console.log(`  Open Web Console   : http://<your-server-ip>:${port}/`);
      console.log(`  One-Time Setup Code: ${app.settings.setupCode}`);
      console.log("====================================================================");
    }
  });

  const shutdown = () => {
    console.log("[obsidian-yjs-sync] shutting down...");
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
