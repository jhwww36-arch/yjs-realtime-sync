#!/usr/bin/env node
/**
 * Panic-Button Disaster Recovery Tool:
 * Rebuilds a clean SQLite Yjs database (and restores binary attachment metadata/blobs)
 * from a plain Markdown directory (such as your GitHub backup or local Vault folder).
 *
 * IMPORTANT: Always stop the obsidian-yjs-sync server container BEFORE running this script!
 *
 * Usage:
 *   node scripts/rebuild-from-markdown.mjs <sourceMarkdownDir> <targetDataDir> [--force]
 */
import * as Y from "yjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SqliteYjsStore } from "../src/sqlite-store.mjs";
import { normalizeVaultPath } from "../src/path-utils.mjs";

const IGNORE_DIRS = new Set([".git", ".obsidian", ".obsidian-mobile", ".trash", "node_modules"]);
const IGNORE_FILES = new Set(["_sync_attachments_manifest.json", ".DS_Store", "Thumbs.db"]);
const SHA256_RE = /^[a-f0-9]{64}$/;

function walk(dir, rootDir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), rootDir, out);
    } else if (entry.isFile()) {
      if (IGNORE_FILES.has(entry.name)) continue;
      out.push(path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, "/"));
    }
  }
  return out;
}

function stableIdForPath(relPath) {
  return crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 20);
}

function sha256FileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hasher = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      size += chunk.byteLength;
      hasher.update(chunk);
    });
    stream.on("end", () => resolve({ hash: hasher.digest("hex"), size }));
    stream.on("error", reject);
  });
}

export async function rebuildFromMarkdown(sourceDir, targetDataDir, { force = false } = {}) {
  const dbFile = path.join(targetDataDir, "yjs-sync.sqlite");
  if (fs.existsSync(dbFile)) {
    if (!force) {
      throw new Error(
        `Target DB already exists (${dbFile}). Stop the server first and pass --force to overwrite.`
      );
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(dbFile + suffix)) fs.unlinkSync(dbFile + suffix);
    }
  }

  const store = new SqliteYjsStore(targetDataDir);
  const blobsDir = path.join(targetDataDir, "blobs");
  fs.mkdirSync(blobsDir, { recursive: true });

  const treeDoc = new Y.Doc();
  const filesMap = treeDoc.getMap("files");

  const relFiles = walk(sourceDir, sourceDir);
  const seenPaths = new Set();
  let notes = 0;
  let binaries = 0;
  let manifestBinariesRestored = 0;
  let manifestBinariesMissingBlob = 0;

  // Pre-compute streaming SHA-256 hashes for any binary files present in sourceDir
  const scannedEntries = [];
  for (const rawRel of relFiles) {
    const rel = normalizeVaultPath(rawRel);
    if (!rel) continue;
    const full = path.join(sourceDir, rawRel);
    const stat = fs.statSync(full);
    if (rel.toLowerCase().endsWith(".md")) {
      scannedEntries.push({ kind: "markdown", rel, full, mtimeMs: Math.trunc(stat.mtimeMs) });
    } else {
      const { hash, size } = await sha256FileStream(full);
      scannedEntries.push({
        kind: "binary",
        rel,
        full,
        hash,
        size,
        mtimeMs: Math.trunc(stat.mtimeMs),
      });
    }
  }

  treeDoc.transact(() => {
    for (const item of scannedEntries) {
      const fileId = stableIdForPath(item.rel);
      seenPaths.add(item.rel);

      if (item.kind === "markdown") {
        const text = fs.readFileSync(item.full, "utf8");
        const noteDoc = new Y.Doc();
        noteDoc.getText("content").insert(0, text);
        store.store(`note:${fileId}`, Y.encodeStateAsUpdate(noteDoc));
        noteDoc.destroy();

        filesMap.set(fileId, {
          id: fileId,
          path: item.rel,
          kind: "markdown",
          deleted: false,
          updatedAt: item.mtimeMs,
          editedBy: "rebuild-script",
        });
        notes++;
      } else {
        const dst = path.join(blobsDir, item.hash.slice(0, 2), item.hash);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (!fs.existsSync(dst)) {
          fs.copyFileSync(item.full, dst);
        }
        filesMap.set(fileId, {
          id: fileId,
          path: item.rel,
          kind: "binary",
          hash: item.hash,
          size: item.size,
          deleted: false,
          updatedAt: item.mtimeMs,
          editedBy: "rebuild-script",
        });
        binaries++;
      }
    }

    // Also restore binary entries recorded in _sync_attachments_manifest.json when EXPORT_INCLUDE_BLOBS=false
    const manifestPath = path.join(sourceDir, "_sync_attachments_manifest.json");
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
        if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
          for (const [rawRel, info] of Object.entries(manifest)) {
            const rel = normalizeVaultPath(rawRel);
            if (!rel || seenPaths.has(rel)) continue;
            const hash = String(info?.hash || "").toLowerCase();
            if (!SHA256_RE.test(hash)) continue;
            const blobFile = path.join(blobsDir, hash.slice(0, 2), hash);
            if (!fs.existsSync(blobFile)) {
              manifestBinariesMissingBlob++;
              continue;
            }
            const blobStat = fs.statSync(blobFile);
            const fileId = stableIdForPath(rel);
            filesMap.set(fileId, {
              id: fileId,
              path: rel,
              kind: "binary",
              hash,
              size: Number(info?.size) || blobStat.size,
              deleted: false,
              updatedAt: Number(info?.updatedAt) || Math.trunc(blobStat.mtimeMs),
              editedBy: "rebuild-script",
            });
            seenPaths.add(rel);
            binaries++;
            manifestBinariesRestored++;
          }
        }
      } catch (err) {
        console.warn("[rebuild] Failed to parse _sync_attachments_manifest.json:", err?.message || err);
      }
    }
  }, "rebuild-script");

  store.store("__vault_tree__", Y.encodeStateAsUpdate(treeDoc));
  treeDoc.destroy();
  store.close();

  return { notes, binaries, manifestBinariesRestored, manifestBinariesMissingBlob };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isMain) {
  const sourceDir = process.argv[2];
  const targetDataDir = process.argv[3];
  const force = process.argv.includes("--force");
  if (!sourceDir || !targetDataDir) {
    console.error("Usage: node scripts/rebuild-from-markdown.mjs <sourceMarkdownDir> <targetDataDir> [--force]");
    process.exit(1);
  }
  const res = await rebuildFromMarkdown(path.resolve(sourceDir), path.resolve(targetDataDir), { force });
  console.log("Rebuild complete:", res);
}
