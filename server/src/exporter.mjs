import * as Y from "yjs";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeVaultPath, shellSingleQuote, validateSshKeyPath } from "./path-utils.mjs";

const execFileAsync = promisify(execFile);

function walkFiles(dir, rootDir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

function pruneEmptyDirs(dir, rootDir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || !entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    pruneEmptyDirs(full, rootDir);
    try {
      if (fs.readdirSync(full).length === 0 && full !== rootDir) {
        fs.rmdirSync(full);
      }
    } catch {}
  }
}

/**
 * Ensures parent directories exist for targetPath, clearing any stale file occupying a parent dir path
 * or stale directory occupying targetPath itself (handles file <-> folder renames safely).
 */
function ensureWritableFilePath(exportRootResolved, fullPath) {
  const rel = path.relative(exportRootResolved, fullPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside exportDir: ${fullPath}`);
  }
  const parts = rel.split(path.sep);
  let cur = exportRootResolved;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (!st.isDirectory()) {
        fs.unlinkSync(cur);
        fs.mkdirSync(cur);
      }
    } else {
      fs.mkdirSync(cur);
    }
  }
  if (fs.existsSync(fullPath) && fs.lstatSync(fullPath).isDirectory()) {
    fs.rmSync(fullPath, { recursive: true, force: true });
  }
}

/**
 * Strictly ONE-WAY read-only plaintext Markdown mirror & optional off-site Git backup.
 * Reads directly from SQLite in bounded chunks (one temp Y.Doc at a time, destroyed immediately)
 * so server RAM stays flat even for thousands of notes.
 */
export class OneWayMirrorExporter {
  constructor(store, blobStore, options = {}) {
    this.store = store;
    this.blobStore = blobStore;
    this.exportDir = options.exportDir;
    this.includeBlobs = Boolean(options.includeBlobs);
    this.gitEnabled = Boolean(options.gitEnabled);
    this.gitRemote = String(options.gitRemote || "").trim();
    this.gitBranch = String(options.gitBranch || "main").trim();
    this.gitAuthorName = String(options.gitAuthorName || "Obsidian Yjs Backup").trim();
    this.gitAuthorEmail = String(options.gitAuthorEmail || "backup@obsidian-yjs-sync.local").trim();
    this.sshKeyPath = validateSshKeyPath(options.sshKeyPath || "");
    this.running = false;
    this.lastRunAt = 0;
    this.lastError = "";
    this.lastStats = null;
  }

  updateConfig(options = {}) {
    if (options.includeBlobs !== undefined) this.includeBlobs = Boolean(options.includeBlobs);
    if (options.gitEnabled !== undefined) this.gitEnabled = Boolean(options.gitEnabled);
    if (options.gitRemote !== undefined) this.gitRemote = String(options.gitRemote || "").trim();
    if (options.gitBranch !== undefined) {
      this.gitBranch = String(options.gitBranch || "main").trim() || "main";
    }
    if (options.sshKeyPath !== undefined) {
      this.sshKeyPath = validateSshKeyPath(options.sshKeyPath || "");
    }
  }

  async runOnce() {
    if (!this.exportDir || this.running) {
      return { skipped: true };
    }
    this.running = true;
    const startedAt = Date.now();
    try {
      const exportRootResolved = path.resolve(this.exportDir);
      fs.mkdirSync(exportRootResolved, { recursive: true });
      const treeState = this.store.fetch("__vault_tree__");
      if (!treeState) {
        this.lastRunAt = Date.now();
        this.lastStats = { notes: 0, attachments: 0, written: 0, removed: 0, gitPushed: false };
        return this.lastStats;
      }

      const treeDoc = new Y.Doc();
      Y.applyUpdate(treeDoc, treeState);
      const filesMap = treeDoc.getMap("files");

      const markdownItems = [];
      const binaryItems = [];
      const expectedPaths = new Set();
      const attachmentManifest = {};

      for (const [fileId, rawMeta] of filesMap.entries()) {
        if (!rawMeta || typeof rawMeta !== "object" || rawMeta.deleted) continue;
        const relPath = normalizeVaultPath(rawMeta.path);
        if (!relPath) continue;

        if (rawMeta.kind === "markdown") {
          expectedPaths.add(relPath);
          markdownItems.push({ fileId, relPath });
        } else if (rawMeta.kind === "binary" && rawMeta.hash) {
          attachmentManifest[relPath] = {
            hash: rawMeta.hash,
            size: Number(rawMeta.size) || 0,
            updatedAt: Number(rawMeta.updatedAt) || 0,
          };
          if (this.includeBlobs && this.blobStore.exists(rawMeta.hash)) {
            expectedPaths.add(relPath);
            binaryItems.push({ relPath, hash: rawMeta.hash });
          }
        }
      }
      treeDoc.destroy();

      const manifestRel = "_sync_attachments_manifest.json";
      expectedPaths.add(manifestRel);

      // Remove stale files & empty dirs FIRST so file <-> directory renames never collide
      let removed = 0;
      for (const rel of walkFiles(exportRootResolved, exportRootResolved)) {
        if (!expectedPaths.has(rel)) {
          const stalePath = path.resolve(exportRootResolved, rel);
          if (stalePath.startsWith(exportRootResolved + path.sep)) {
            fs.unlinkSync(stalePath);
            removed++;
          }
        }
      }
      pruneEmptyDirs(exportRootResolved, exportRootResolved);

      let written = 0;
      for (const { fileId, relPath } of markdownItems) {
        const noteState = this.store.fetch(`note:${fileId}`);
        let text = "";
        if (noteState) {
          const noteDoc = new Y.Doc();
          Y.applyUpdate(noteDoc, noteState);
          text = noteDoc.getText("content").toString();
          noteDoc.destroy();
        }
        const full = path.resolve(exportRootResolved, relPath);
        ensureWritableFilePath(exportRootResolved, full);
        const existing = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
        if (existing !== text) {
          fs.writeFileSync(full, text, "utf8");
          written++;
        }
      }

      for (const { relPath, hash } of binaryItems) {
        const full = path.resolve(exportRootResolved, relPath);
        ensureWritableFilePath(exportRootResolved, full);
        const srcStat = this.blobStore.stat(hash);
        const dstStat = fs.existsSync(full) ? fs.statSync(full) : null;
        if (!dstStat || !srcStat || dstStat.size !== srcStat.size) {
          fs.copyFileSync(this.blobStore.blobPath(hash), full);
          written++;
        }
      }

      // Write attachment manifest for recovery visibility
      const manifestJson = JSON.stringify(attachmentManifest, null, 2) + "\n";
      const manifestFull = path.resolve(exportRootResolved, manifestRel);
      const prevManifest = fs.existsSync(manifestFull) ? fs.readFileSync(manifestFull, "utf8") : null;
      if (prevManifest !== manifestJson) {
        fs.writeFileSync(manifestFull, manifestJson, "utf8");
        written++;
      }

      let gitPushed = false;
      if (this.gitEnabled && this.gitRemote) {
        gitPushed = await this.commitAndPushGit();
      }

      this.lastRunAt = Date.now();
      this.lastError = "";
      this.lastStats = {
        notes: markdownItems.length,
        attachments: Object.keys(attachmentManifest).length,
        written,
        removed,
        gitPushed,
        durationMs: Date.now() - startedAt,
      };
      return this.lastStats;
    } catch (err) {
      this.lastError = String(err?.message || err);
      console.error("[obsidian-yjs-sync] export error:", this.lastError);
      throw err;
    } finally {
      this.running = false;
    }
  }

  async commitAndPushGit() {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: this.gitAuthorName,
      GIT_AUTHOR_EMAIL: this.gitAuthorEmail,
      GIT_COMMITTER_NAME: this.gitAuthorName,
      GIT_COMMITTER_EMAIL: this.gitAuthorEmail,
    };
    if (this.sshKeyPath) {
      const safeKey = validateSshKeyPath(this.sshKeyPath);
      env.GIT_SSH_COMMAND = `ssh -i ${shellSingleQuote(safeKey)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }

    const git = (args) =>
      execFileAsync("git", args, { cwd: this.exportDir, env, timeout: 60_000 });

    if (!fs.existsSync(path.join(this.exportDir, ".git"))) {
      await git(["init", "-b", this.gitBranch]);
      await git(["remote", "add", "origin", this.gitRemote]);
    } else {
      try {
        const { stdout } = await git(["remote", "get-url", "origin"]);
        if (stdout.trim() !== this.gitRemote) {
          await git(["remote", "set-url", "origin", this.gitRemote]);
        }
      } catch {
        await git(["remote", "add", "origin", this.gitRemote]);
      }
    }

    await git(["add", "-A"]);
    const { stdout: statusOut } = await git(["status", "--porcelain"]);
    let hasNewCommit = false;
    if (statusOut.trim()) {
      const stamp = new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
      await git(["commit", "-m", `vault snapshot ${stamp}`]);
      hasNewCommit = true;
    }

    // Also push if an earlier commit failed to push due to transient network error
    let hasUnpushed = hasNewCommit;
    if (!hasUnpushed) {
      try {
        const { stdout: aheadOut } = await git([
          "rev-list",
          "--count",
          `origin/${this.gitBranch}..HEAD`,
        ]);
        hasUnpushed = Number(aheadOut.trim()) > 0;
      } catch {
        // Remote tracking ref doesn't exist yet; check if HEAD exists locally
        try {
          await git(["rev-parse", "--verify", "HEAD"]);
          hasUnpushed = true;
        } catch {
          hasUnpushed = false;
        }
      }
    }

    if (!hasUnpushed) {
      return false;
    }

    await git(["push", "-u", "origin", this.gitBranch]);
    return true;
  }

  getStatus() {
    return {
      enabled: Boolean(this.exportDir),
      gitEnabled: this.gitEnabled && Boolean(this.gitRemote),
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      lastStats: this.lastStats,
    };
  }
}
