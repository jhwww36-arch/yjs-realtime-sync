import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_CHUNK_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Content-addressed binary blob store for Obsidian attachments (images, PDFs, etc.).
 * Enforces per-file size limit, chunk TTL cleanup, and total storage quota (including pending .chunks/).
 */
export class BlobStore {
  constructor(
    dataDir,
    {
      maxFileBytes = 50 * 1024 * 1024,
      maxTotalBytes = 15 * 1024 * 1024 * 1024,
      chunkTtlMs = DEFAULT_CHUNK_TTL_MS,
    } = {}
  ) {
    this.rootDir = path.join(dataDir, "blobs");
    this.maxFileBytes = maxFileBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.chunkTtlMs = chunkTtlMs;
    fs.mkdirSync(this.rootDir, { recursive: true });
    this.sweepStaleChunks(this.chunkTtlMs);
    this.cachedTotalBytes = this.computeTotalBytes();
  }

  setLimits({ maxFileBytes, maxTotalBytes } = {}) {
    if (Number.isFinite(maxFileBytes) && maxFileBytes > 0) {
      this.maxFileBytes = maxFileBytes;
    }
    if (Number.isFinite(maxTotalBytes) && maxTotalBytes > 0) {
      this.maxTotalBytes = maxTotalBytes;
    }
  }

  isValidHash(hash) {
    return typeof hash === "string" && SHA256_RE.test(hash);
  }

  blobPath(hash) {
    const prefix = hash.slice(0, 2);
    return path.join(this.rootDir, prefix, hash);
  }

  exists(hash) {
    if (!this.isValidHash(hash)) return false;
    return fs.existsSync(this.blobPath(hash));
  }

  stat(hash) {
    if (!this.isValidHash(hash)) return null;
    const p = this.blobPath(hash);
    if (!fs.existsSync(p)) return null;
    return fs.statSync(p);
  }

  createReadStream(hash) {
    return fs.createReadStream(this.blobPath(hash));
  }

  async putFromStream(expectedHash, req) {
    if (!this.isValidHash(expectedHash)) {
      throw Object.assign(new Error("Invalid SHA-256 hash"), { status: 400 });
    }
    const target = this.blobPath(expectedHash);
    if (fs.existsSync(target)) {
      req.resume();
      const s = fs.statSync(target);
      return { hash: expectedHash, size: s.size, deduplicated: true };
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const hasher = crypto.createHash("sha256");
    const out = fs.createWriteStream(tmpPath);
    let received = 0;
    let aborted = false;

    try {
      await new Promise((resolve, reject) => {
        const fail = (err) => {
          if (aborted) return;
          aborted = true;
          req.pause();
          out.destroy();
          reject(err);
        };
        req.on("data", (chunk) => {
          if (aborted) return;
          received += chunk.length;
          if (received > this.maxFileBytes) {
            fail(Object.assign(new Error("Attachment exceeds max file size limit"), { status: 413 }));
            return;
          }
          if (this.cachedTotalBytes + received > this.maxTotalBytes) {
            fail(Object.assign(new Error("Blob storage quota exceeded"), { status: 507 }));
            return;
          }
          hasher.update(chunk);
          if (!out.write(chunk)) {
            req.pause();
            out.once("drain", () => {
              if (!aborted) req.resume();
            });
          }
        });
        req.on("end", () => {
          if (aborted) return;
          out.end(() => resolve());
        });
        req.on("aborted", () => {
          fail(Object.assign(new Error("Client aborted upload"), { status: 499 }));
        });
        req.on("error", fail);
        out.on("error", fail);
      });

      const actualHash = hasher.digest("hex");
      if (actualHash !== expectedHash) {
        throw Object.assign(
          new Error(`SHA-256 mismatch: expected ${expectedHash}, got ${actualHash}`),
          { status: 400 }
        );
      }

      fs.renameSync(tmpPath, target);
      this.cachedTotalBytes += received;
      return { hash: expectedHash, size: received, deduplicated: false };
    } catch (err) {
      try { out.destroy(); } catch {}
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  chunksRoot() {
    return path.join(this.rootDir, ".chunks");
  }

  chunkDir(hash) {
    return path.join(this.chunksRoot(), hash);
  }

  async putChunkFromStream(expectedHash, index, req) {
    if (!this.isValidHash(expectedHash)) {
      throw Object.assign(new Error("Invalid SHA-256 hash"), { status: 400 });
    }
    const idx = Number(index);
    if (!Number.isInteger(idx) || idx < 0 || idx > 1000) {
      throw Object.assign(new Error("Invalid chunk index"), { status: 400 });
    }
    if (this.exists(expectedHash)) {
      req.resume();
      return { hash: expectedHash, index: idx, deduplicated: true };
    }

    const dir = this.chunkDir(expectedHash);
    fs.mkdirSync(dir, { recursive: true });
    const chunkPath = path.join(dir, String(idx).padStart(6, "0"));
    const prevChunkSize = fs.existsSync(chunkPath) ? fs.statSync(chunkPath).size : 0;
    const tmpPath = `${chunkPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const out = fs.createWriteStream(tmpPath);
    let received = 0;
    let aborted = false;
    const maxChunk = Math.min(4 * 1024 * 1024, this.maxFileBytes);

    try {
      await new Promise((resolve, reject) => {
        const fail = (err) => {
          if (aborted) return;
          aborted = true;
          req.pause();
          out.destroy();
          reject(err);
        };
        req.on("data", (chunk) => {
          if (aborted) return;
          received += chunk.length;
          if (received > maxChunk) {
            fail(Object.assign(new Error("Chunk exceeds size limit"), { status: 413 }));
            return;
          }
          if (this.cachedTotalBytes - prevChunkSize + received > this.maxTotalBytes) {
            fail(Object.assign(new Error("Blob storage quota exceeded"), { status: 507 }));
            return;
          }
          if (!out.write(chunk)) {
            req.pause();
            out.once("drain", () => {
              if (!aborted) req.resume();
            });
          }
        });
        req.on("end", () => {
          if (aborted) return;
          out.end(() => resolve());
        });
        req.on("aborted", () => {
          fail(Object.assign(new Error("Client aborted chunk upload"), { status: 499 }));
        });
        req.on("error", fail);
        out.on("error", fail);
      });

      fs.renameSync(tmpPath, chunkPath);
      this.cachedTotalBytes = Math.max(0, this.cachedTotalBytes - prevChunkSize + received);
      return { hash: expectedHash, index: idx, size: received, deduplicated: false };
    } catch (err) {
      try { out.destroy(); } catch {}
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  async commitChunks(expectedHash, totalChunks) {
    if (!this.isValidHash(expectedHash)) {
      throw Object.assign(new Error("Invalid SHA-256 hash"), { status: 400 });
    }
    const dir = this.chunkDir(expectedHash);
    if (this.exists(expectedHash)) {
      fs.rmSync(dir, { recursive: true, force: true });
      this.cachedTotalBytes = this.computeTotalBytes();
      const s = fs.statSync(this.blobPath(expectedHash));
      return { hash: expectedHash, size: s.size, deduplicated: true };
    }
    const count = Number(totalChunks);
    if (!Number.isInteger(count) || count <= 0 || count > 1000) {
      throw Object.assign(new Error("Invalid totalChunks"), { status: 400 });
    }

    const chunkPaths = [];
    for (let i = 0; i < count; i++) {
      const cp = path.join(dir, String(i).padStart(6, "0"));
      if (!fs.existsSync(cp)) {
        throw Object.assign(new Error(`Missing chunk ${i}`), { status: 400 });
      }
      chunkPaths.push(cp);
    }

    const target = this.blobPath(expectedHash);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const hasher = crypto.createHash("sha256");
    const out = fs.createWriteStream(tmpPath);
    let totalSize = 0;
    let shouldDropChunksOnError = false;

    try {
      for (const cp of chunkPaths) {
        await new Promise((resolve, reject) => {
          const inp = fs.createReadStream(cp);
          let failed = false;
          const fail = (err) => {
            if (failed) return;
            failed = true;
            inp.destroy();
            reject(err);
          };
          inp.on("data", (buf) => {
            if (failed) return;
            totalSize += buf.byteLength;
            if (totalSize > this.maxFileBytes) {
              shouldDropChunksOnError = true;
              fail(Object.assign(new Error("Attachment exceeds max file size limit"), { status: 413 }));
              return;
            }
            hasher.update(buf);
            if (!out.write(buf)) {
              inp.pause();
              out.once("drain", () => {
                if (!failed) inp.resume();
              });
            }
          });
          inp.on("end", resolve);
          inp.on("error", fail);
          out.once("error", fail);
        });
      }

      await new Promise((resolve, reject) => {
        out.end((err) => (err ? reject(err) : resolve()));
      });

      const actualHash = hasher.digest("hex");
      if (actualHash !== expectedHash) {
        shouldDropChunksOnError = true;
        throw Object.assign(
          new Error(`SHA-256 mismatch on commit: expected ${expectedHash}, got ${actualHash}`),
          { status: 400 }
        );
      }

      // Quota check excluding this upload's own chunk dir (which is being replaced by target)
      const currentWithoutThisChunk = Math.max(0, this.computeTotalBytes() - this.dirBytes(dir));
      if (currentWithoutThisChunk + totalSize > this.maxTotalBytes) {
        shouldDropChunksOnError = true;
        throw Object.assign(new Error("Blob storage quota exceeded"), { status: 507 });
      }

      fs.renameSync(tmpPath, target);
      fs.rmSync(dir, { recursive: true, force: true });
      this.cachedTotalBytes = currentWithoutThisChunk + totalSize;
      return { hash: expectedHash, size: totalSize, deduplicated: false };
    } catch (err) {
      try { out.destroy(); } catch {}
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      if (shouldDropChunksOnError) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        this.cachedTotalBytes = this.computeTotalBytes();
      }
      throw err;
    }
  }

  dirBytes(dirPath) {
    let bytes = 0;
    if (!fs.existsSync(dirPath)) return 0;
    for (const f of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, f.name);
      if (f.isFile()) {
        try {
          bytes += fs.statSync(full).size;
        } catch {}
      } else if (f.isDirectory()) {
        bytes += this.dirBytes(full);
      }
    }
    return bytes;
  }

  /**
   * Removes stale uncommitted .chunks/<hash> directories older than ttlMs.
   */
  sweepStaleChunks(ttlMs = this.chunkTtlMs) {
    const chunksDir = this.chunksRoot();
    if (!fs.existsSync(chunksDir)) return { removedDirs: 0, freedBytes: 0 };
    const cutoff = Date.now() - ttlMs;
    let removedDirs = 0;
    let freedBytes = 0;

    for (const entry of fs.readdirSync(chunksDir, { withFileTypes: true })) {
      const full = path.join(chunksDir, entry.name);
      try {
        let newestMtime = fs.statSync(full).mtimeMs;
        if (entry.isDirectory()) {
          for (const child of fs.readdirSync(full, { withFileTypes: true })) {
            try {
              const cm = fs.statSync(path.join(full, child.name)).mtimeMs;
              if (cm > newestMtime) newestMtime = cm;
            } catch {}
          }
        }
        if (newestMtime < cutoff) {
          freedBytes += entry.isDirectory() ? this.dirBytes(full) : fs.statSync(full).size;
          fs.rmSync(full, { recursive: true, force: true });
          removedDirs++;
        }
      } catch {}
    }

    if (removedDirs > 0) {
      this.cachedTotalBytes = this.computeTotalBytes();
    }
    return { removedDirs, freedBytes };
  }

  computeTotalBytes() {
    let blobBytes = 0;
    let pendingChunkBytes = 0;
    let count = 0;
    if (!fs.existsSync(this.rootDir)) {
      this.cachedCount = 0;
      this.cachedPendingChunkBytes = 0;
      return 0;
    }
    for (const sub of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const subDir = path.join(this.rootDir, sub.name);
      if (sub.name === ".chunks") {
        pendingChunkBytes += this.dirBytes(subDir);
        continue;
      }
      for (const f of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!f.isFile() || f.name.endsWith(".tmp")) continue;
        try {
          blobBytes += fs.statSync(path.join(subDir, f.name)).size;
          count++;
        } catch {}
      }
    }
    this.cachedCount = count;
    this.cachedPendingChunkBytes = pendingChunkBytes;
    return blobBytes + pendingChunkBytes;
  }

  getStats() {
    this.cachedTotalBytes = this.computeTotalBytes();
    return {
      blobCount: this.cachedCount || 0,
      totalBytes: this.cachedTotalBytes,
      pendingChunkBytes: this.cachedPendingChunkBytes || 0,
      maxFileBytes: this.maxFileBytes,
      maxTotalBytes: this.maxTotalBytes,
    };
  }
}
