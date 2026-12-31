import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseAllowedTokens } from "./auth.mjs";
import { validateSshKeyPath } from "./path-utils.mjs";

const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizePublicUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    throw Object.assign(new Error("Invalid public URL / domain"), { status: 400 });
  }
}

function maskToken(token) {
  if (!token || token.length < 10) return "****";
  return `${token.slice(0, 6)}••••${token.slice(-4)}`;
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = crypto.scryptSync(String(password), salt, 32).toString("hex");
  return `scrypt$${salt}$${key}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof storedHash !== "string" || !storedHash.startsWith("scrypt$")) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const actual = crypto.scryptSync(String(password || ""), salt, 32);
    const expected = Buffer.from(expectedHex, "hex");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Persistent JSON runtime configuration store (<dataDir>/settings.json).
 * Single-owner password-only Admin Console auth (salted scrypt + HMAC session cookie),
 * strictly separated from Obsidian client SYNC_TOKENs.
 */
export class RuntimeSettingsStore {
  constructor(dataDir, envDefaults = {}) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "settings.json");
    fs.mkdirSync(dataDir, { recursive: true });

    const envTokens = parseAllowedTokens(envDefaults.tokens || "");
    const envAdminPass = String(envDefaults.adminPassword || "").trim();

    this.defaults = {
      adminPasswordHash: envAdminPass.length >= 8 ? hashPassword(envAdminPass) : "",
      sessionSecret: crypto.randomBytes(32).toString("hex"),
      publicUrl: envDefaults.publicUrl ? normalizePublicUrl(envDefaults.publicUrl) : "",
      tokens: envTokens,
      maxBlobMb: clampNumber(envDefaults.maxBlobMb, 1, 500, 50),
      maxTotalBlobGb: clampNumber(envDefaults.maxTotalBlobGb, 1, 1000, 15),
      exportIntervalMinutes: clampNumber(envDefaults.exportIntervalMinutes, 0, 1440, 15),
      exportIncludeBlobs: Boolean(envDefaults.exportIncludeBlobs),
      gitBackupEnabled: Boolean(envDefaults.gitBackupEnabled),
      gitRemote: String(envDefaults.gitRemote || "").trim(),
      gitBranch: String(envDefaults.gitBranch || "main").trim() || "main",
      gitSshKeyPath: validateSshKeyPath(envDefaults.gitSshKeyPath || ""),
      updatedAt: 0,
    };

    this.state = { ...this.defaults, tokens: [...this.defaults.tokens] };
    this.loadFromDisk();

    this.setupAttempts = [];
    this.loginAttempts = [];
    // One-time setup code is active whenever no admin password is set yet
    if (!this.hasAdminAccount()) {
      const explicitCode = String(envDefaults.setupCode || "").trim();
      this.setupCode = explicitCode.length >= 8 ? explicitCode : this.generateSetupCode();
    } else {
      this.setupCode = "";
    }
  }

  generateSetupCode() {
    const raw = crypto.randomBytes(8).toString("hex").toUpperCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
  }

  generateAccessToken() {
    return crypto.randomBytes(32).toString("hex");
  }

  loadFromDisk() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;

      const diskTokens = Array.isArray(parsed.tokens)
        ? parsed.tokens.map((t) => String(t || "").trim()).filter((t) => t.length >= 16)
        : [];
      const mergedTokens = diskTokens.length > 0 ? diskTokens : this.defaults.tokens;

      this.state = {
        adminPasswordHash:
          typeof parsed.adminPasswordHash === "string" && parsed.adminPasswordHash.startsWith("scrypt$")
            ? parsed.adminPasswordHash
            : this.defaults.adminPasswordHash,
        sessionSecret:
          typeof parsed.sessionSecret === "string" && parsed.sessionSecret.length >= 32
            ? parsed.sessionSecret
            : this.defaults.sessionSecret,
        publicUrl:
          typeof parsed.publicUrl === "string"
            ? parsed.publicUrl.trim()
            : this.defaults.publicUrl,
        tokens: [...new Set(mergedTokens)],
        maxBlobMb: clampNumber(parsed.maxBlobMb, 1, 500, this.defaults.maxBlobMb),
        maxTotalBlobGb: clampNumber(parsed.maxTotalBlobGb, 1, 1000, this.defaults.maxTotalBlobGb),
        exportIntervalMinutes: clampNumber(
          parsed.exportIntervalMinutes,
          0,
          1440,
          this.defaults.exportIntervalMinutes
        ),
        exportIncludeBlobs:
          typeof parsed.exportIncludeBlobs === "boolean"
            ? parsed.exportIncludeBlobs
            : this.defaults.exportIncludeBlobs,
        gitBackupEnabled:
          typeof parsed.gitBackupEnabled === "boolean"
            ? parsed.gitBackupEnabled
            : this.defaults.gitBackupEnabled,
        gitRemote:
          typeof parsed.gitRemote === "string" ? parsed.gitRemote.trim() : this.defaults.gitRemote,
        gitBranch:
          typeof parsed.gitBranch === "string" && SAFE_GIT_BRANCH_RE.test(parsed.gitBranch.trim())
            ? parsed.gitBranch.trim()
            : this.defaults.gitBranch,
        gitSshKeyPath:
          typeof parsed.gitSshKeyPath === "string"
            ? (() => {
                try {
                  return validateSshKeyPath(parsed.gitSshKeyPath);
                } catch {
                  return this.defaults.gitSshKeyPath;
                }
              })()
            : this.defaults.gitSshKeyPath,
        updatedAt: Number(parsed.updatedAt) || 0,
      };
    } catch (err) {
      console.warn("[obsidian-yjs-sync] failed to parse settings.json, using env defaults:", err?.message || err);
    }
  }

  saveToDisk() {
    this.state.updatedAt = Date.now();
    const tmp = `${this.filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const body = JSON.stringify(this.state, null, 2) + "\n";
    fs.writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {}
  }

  hasAdminAccount() {
    return Boolean(this.state.adminPasswordHash && this.state.adminPasswordHash.startsWith("scrypt$"));
  }

  isConfigured() {
    return this.state.tokens.length > 0;
  }

  getAllowedTokens() {
    return this.state.tokens;
  }

  getRuntimeValues() {
    return {
      publicUrl: this.state.publicUrl,
      maxBlobBytes: Math.round(this.state.maxBlobMb * 1024 * 1024),
      maxTotalBlobBytes: Math.round(this.state.maxTotalBlobGb * 1024 * 1024 * 1024),
      maxBlobMb: this.state.maxBlobMb,
      maxTotalBlobGb: this.state.maxTotalBlobGb,
      exportIntervalMinutes: this.state.exportIntervalMinutes,
      exportIncludeBlobs: this.state.exportIncludeBlobs,
      gitBackupEnabled: this.state.gitBackupEnabled,
      gitRemote: this.state.gitRemote,
      gitBranch: this.state.gitBranch,
      gitSshKeyPath: this.state.gitSshKeyPath,
      updatedAt: this.state.updatedAt,
    };
  }

  /**
   * Returns admin-authenticated config including full Sync Tokens so the owner
   * can sign into the Web Console on any new device with their password and copy them.
   */
  getAdminConfig() {
    let sshPublicKey = "";
    if (this.state.gitSshKeyPath) {
      const pubPath = `${this.state.gitSshKeyPath}.pub`;
      try {
        if (fs.existsSync(pubPath)) {
          sshPublicKey = fs.readFileSync(pubPath, "utf8").trim();
        }
      } catch {}
    }

    return {
      configured: this.isConfigured(),
      hasAdminAccount: this.hasAdminAccount(),
      publicUrl: this.state.publicUrl,
      tokens: this.state.tokens.map((tok, index) => ({
        index,
        value: tok,
        masked: maskToken(tok),
        length: tok.length,
      })),
      maxBlobMb: this.state.maxBlobMb,
      maxTotalBlobGb: this.state.maxTotalBlobGb,
      exportIntervalMinutes: this.state.exportIntervalMinutes,
      exportIncludeBlobs: this.state.exportIncludeBlobs,
      gitBackupEnabled: this.state.gitBackupEnabled,
      gitRemote: this.state.gitRemote,
      gitBranch: this.state.gitBranch,
      gitSshKeyPath: this.state.gitSshKeyPath,
      sshPublicKey,
      updatedAt: this.state.updatedAt,
    };
  }

  createSessionToken() {
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = Buffer.from(
      JSON.stringify({ exp, n: crypto.randomBytes(8).toString("hex") }),
      "utf8"
    ).toString("base64url");
    const sig = crypto
      .createHmac("sha256", this.state.sessionSecret)
      .update(payload)
      .digest("base64url");
    return `${payload}.${sig}`;
  }

  verifySessionToken(raw) {
    if (typeof raw !== "string" || !raw.includes(".") || !this.hasAdminAccount()) return false;
    const [payload, sig] = raw.split(".");
    if (!payload || !sig) return false;
    const expected = crypto
      .createHmac("sha256", this.state.sessionSecret)
      .update(payload)
      .digest("base64url");
    const a = Buffer.from(sig, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
      const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return Boolean(data && Number.isFinite(data.exp) && Date.now() < data.exp);
    } catch {
      return false;
    }
  }

  verifySetupAuthorization(candidate) {
    if (this.hasAdminAccount()) {
      throw Object.assign(new Error("Admin password is already set"), { status: 403 });
    }
    const now = Date.now();
    this.setupAttempts = this.setupAttempts.filter((ts) => now - ts < 5 * 60_000);
    if (this.setupAttempts.length >= 10) {
      throw Object.assign(new Error("Too many setup attempts; wait 5 minutes"), { status: 429 });
    }
    this.setupAttempts.push(now);

    const cand = String(candidate || "").trim();
    if (!cand) {
      throw Object.assign(new Error("Setup code is required"), { status: 401 });
    }
    const candBuf = Buffer.from(cand, "utf8");

    // Accept one-time Setup Code OR an existing env SYNC_TOKEN (for upgrading existing servers)
    if (this.setupCode) {
      const codeBuf = Buffer.from(this.setupCode, "utf8");
      if (candBuf.length === codeBuf.length && crypto.timingSafeEqual(candBuf, codeBuf)) {
        return;
      }
    }
    for (const tok of this.state.tokens) {
      const tokBuf = Buffer.from(tok, "utf8");
      if (candBuf.length === tokBuf.length && crypto.timingSafeEqual(candBuf, tokBuf)) {
        return;
      }
    }
    throw Object.assign(new Error("Invalid setup code"), { status: 401 });
  }

  registerAdminAccount(payload = {}) {
    this.verifySetupAuthorization(payload.setupCode);

    const password = String(payload.password || "");
    if (password.length < 8 || password.length > 128) {
      throw Object.assign(new Error("Password must be 8-128 characters"), { status: 400 });
    }

    this.applySettingsPatch(payload);

    const customToken = String(payload.token || "").trim();
    if (customToken) {
      if (customToken.length < 16 || /\s/.test(customToken)) {
        throw Object.assign(new Error("Sync token must be at least 16 non-whitespace characters"), {
          status: 400,
        });
      }
      if (!this.state.tokens.includes(customToken)) {
        this.state.tokens.unshift(customToken);
      }
    } else if (this.state.tokens.length === 0) {
      this.state.tokens = [this.generateAccessToken()];
    }

    this.state.adminPasswordHash = hashPassword(password);
    this.state.sessionSecret = crypto.randomBytes(32).toString("hex");
    this.setupCode = "";
    this.saveToDisk();

    return {
      sessionToken: this.createSessionToken(),
      token: this.state.tokens[0],
      config: this.getAdminConfig(),
    };
  }

  loginAdmin({ password = "" } = {}) {
    if (!this.hasAdminAccount()) {
      throw Object.assign(new Error("Admin password not set yet"), { status: 403 });
    }
    const now = Date.now();
    this.loginAttempts = this.loginAttempts.filter((ts) => now - ts < 5 * 60_000);
    if (this.loginAttempts.length >= 10) {
      throw Object.assign(new Error("Too many failed login attempts; wait 5 minutes"), { status: 429 });
    }

    if (!verifyPassword(password, this.state.adminPasswordHash)) {
      this.loginAttempts.push(now);
      throw Object.assign(new Error("Invalid password"), { status: 401 });
    }
    this.loginAttempts = [];
    return {
      sessionToken: this.createSessionToken(),
      config: this.getAdminConfig(),
    };
  }

  changeAdminPassword({ currentPassword = "", newPassword = "" } = {}) {
    if (!this.hasAdminAccount()) {
      throw Object.assign(new Error("Admin password not set yet"), { status: 403 });
    }
    if (!verifyPassword(currentPassword, this.state.adminPasswordHash)) {
      throw Object.assign(new Error("Current password is incorrect"), { status: 401 });
    }
    const nextPass = String(newPassword || "");
    if (nextPass.length < 8 || nextPass.length > 128) {
      throw Object.assign(new Error("New password must be 8-128 characters"), { status: 400 });
    }
    this.state.adminPasswordHash = hashPassword(nextPass);
    // Rotate session secret so old sessions on other browsers are invalidated
    this.state.sessionSecret = crypto.randomBytes(32).toString("hex");
    this.saveToDisk();
    return {
      sessionToken: this.createSessionToken(),
      config: this.getAdminConfig(),
    };
  }

  applySettingsPatch(patch = {}) {
    if (patch.publicUrl !== undefined) {
      this.state.publicUrl = normalizePublicUrl(patch.publicUrl);
    }
    if (patch.maxBlobMb !== undefined) {
      const n = Number(patch.maxBlobMb);
      if (!Number.isFinite(n) || n < 1 || n > 500) {
        throw Object.assign(new Error("maxBlobMb must be between 1 and 500"), { status: 400 });
      }
      this.state.maxBlobMb = Math.round(n);
    }
    if (patch.maxTotalBlobGb !== undefined) {
      const n = Number(patch.maxTotalBlobGb);
      if (!Number.isFinite(n) || n < 1 || n > 1000) {
        throw Object.assign(new Error("maxTotalBlobGb must be between 1 and 1000"), { status: 400 });
      }
      this.state.maxTotalBlobGb = Math.round(n * 10) / 10;
    }
    if (patch.exportIntervalMinutes !== undefined) {
      const n = Number(patch.exportIntervalMinutes);
      if (!Number.isFinite(n) || n < 0 || n > 1440) {
        throw Object.assign(new Error("exportIntervalMinutes must be between 0 and 1440"), {
          status: 400,
        });
      }
      this.state.exportIntervalMinutes = Math.round(n);
    }
    if (patch.exportIncludeBlobs !== undefined) {
      this.state.exportIncludeBlobs = Boolean(patch.exportIncludeBlobs);
    }
    if (patch.gitBackupEnabled !== undefined) {
      this.state.gitBackupEnabled = Boolean(patch.gitBackupEnabled);
    }
    if (patch.gitRemote !== undefined) {
      const remote = String(patch.gitRemote || "").trim();
      if (remote.length > 512 || /[\r\n\x00]/.test(remote)) {
        throw Object.assign(new Error("Invalid gitRemote"), { status: 400 });
      }
      this.state.gitRemote = remote;
    }
    if (patch.gitBranch !== undefined) {
      const br = String(patch.gitBranch || "").trim() || "main";
      if (!SAFE_GIT_BRANCH_RE.test(br) || br.startsWith("-")) {
        throw Object.assign(new Error("Invalid gitBranch"), { status: 400 });
      }
      this.state.gitBranch = br;
    }
    if (patch.gitSshKeyPath !== undefined) {
      this.state.gitSshKeyPath = validateSshKeyPath(patch.gitSshKeyPath);
    }
  }

  updateConfig(patch = {}) {
    this.applySettingsPatch(patch);
    this.saveToDisk();
    return this.getAdminConfig();
  }

  addToken(customToken = "") {
    const token = String(customToken || "").trim() || this.generateAccessToken();
    if (token.length < 16 || token.length > 256 || /\s/.test(token)) {
      throw Object.assign(new Error("Token must be 16-256 non-whitespace characters"), {
        status: 400,
      });
    }
    if (this.state.tokens.length >= 10) {
      throw Object.assign(new Error("Maximum 10 active tokens allowed"), { status: 400 });
    }
    if (!this.state.tokens.includes(token)) {
      this.state.tokens.push(token);
      this.saveToDisk();
    }
    return { token, config: this.getAdminConfig() };
  }

  removeToken(index) {
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.state.tokens.length) {
      throw Object.assign(new Error("Invalid token index"), { status: 400 });
    }
    if (this.state.tokens.length <= 1) {
      throw Object.assign(new Error("Cannot delete the last remaining access token"), {
        status: 400,
      });
    }
    this.state.tokens.splice(idx, 1);
    this.saveToDisk();
    return this.getAdminConfig();
  }
}
