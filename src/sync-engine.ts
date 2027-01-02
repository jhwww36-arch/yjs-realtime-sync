import * as Y from "yjs";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import { App, MarkdownView, Platform, TFile, TFolder, normalizePath } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { BlobClient } from "./blob-client";
import {
  EchoSuppressor,
  ORIGIN_CM6_LOCAL,
  ORIGIN_DISK_SYNC,
  applyMinimalDiffToYText,
} from "./disk-bridge";
import { patchEditorViewToText } from "./editor-binding";
import {
  buildConflictPath,
  caseFoldPath,
  compileIgnoreMatchers,
  isMarkdownPath,
  normalizeVaultPath,
  randomId,
  sha256Hex,
  shouldIgnorePath,
} from "./path-utils";
import type {
  SyncConnectionState,
  SyncHealthSnapshot,
  VaultFileMeta,
  YjsSyncSettings,
} from "./types";

const TREE_DOC_NAME = "__vault_tree__";
const TREE_ORIGIN_LOCAL = "local-tree-op";

interface ActiveNoteHandle {
  fileId: string;
  path: string;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  idb: IndexeddbPersistence | null;
  synced: boolean;
  syncPromise: Promise<boolean>;
  cancelSync: () => void;
  pinned: boolean;
  idleTimer: number | null;
  diskFlushTimer: number | null;
  cleanupObserver: () => void;
}

export class YjsSyncEngine {
  private socket: HocuspocusProviderWebsocket | null = null;
  private treeDoc: Y.Doc | null = null;
  private treeProvider: HocuspocusProvider | null = null;
  private treeIdb: IndexeddbPersistence | null = null;
  private activeNotes = new Map<string, ActiveNoteHandle>(); // fileId -> handle
  private pathToId = new Map<string, string>(); // normalized path -> fileId
  private idToPath = new Map<string, string>(); // fileId -> normalized path
  private caseFoldToId = new Map<string, string>(); // caseFold(path) -> fileId
  private echo = new EchoSuppressor();
  private blobs: BlobClient;
  private ignoreRegexes: RegExp[] = [];
  private mdQueue: Array<() => Promise<void>> = [];
  private mdRunning = 0;
  private blobQueue: Array<() => Promise<void>> = [];
  private blobRunning = 0;
  private perPathLocks = new Map<string, Promise<void>>();
  private dedupingIds = new Set<string>();
  private sessionId = 0;
  private started = false;
  private destroyed = false;
  private treeSynced = false;
  private health: SyncHealthSnapshot = {
    state: "disconnected",
    lastSyncedAt: 0,
    activeDocs: 0,
    trackedFiles: 0,
    pendingJobs: 0,
    conflictCount: 0,
    lastError: "",
  };
  private healthListeners = new Set<(snap: SyncHealthSnapshot) => void>();
  private heartbeatTimer: number | null = null;
  private treeTouchTimers = new Map<string, number>();
  private onVisibilityChangeBound: () => void;
  private onOnlineBound: () => void;

  constructor(
    private app: App,
    private getSettings: () => YjsSyncSettings
  ) {
    this.blobs = new BlobClient(
      () => this.getHttpBaseUrl(),
      () => this.getSettings().token.trim()
    );
    this.onVisibilityChangeBound = () => {
      if (document.visibilityState === "visible") {
        this.reconnectIfNeeded();
      }
    };
    this.onOnlineBound = () => {
      this.reconnectIfNeeded();
    };
  }

  getBlobClient(): BlobClient {
    return this.blobs;
  }

  getHealth(): SyncHealthSnapshot {
    const pendingJobs =
      this.mdQueue.length + this.mdRunning + this.blobQueue.length + this.blobRunning;
    const effectiveState: SyncConnectionState =
      this.health.state === "connected" && pendingJobs > 0 ? "syncing" : this.health.state;
    return {
      ...this.health,
      state: effectiveState,
      activeDocs: this.activeNotes.size,
      trackedFiles: this.pathToId.size,
      pendingJobs,
    };
  }

  onHealthChange(cb: (snap: SyncHealthSnapshot) => void): () => void {
    this.healthListeners.add(cb);
    cb(this.getHealth());
    return () => this.healthListeners.delete(cb);
  }

  private emitHealth(patch: Partial<SyncHealthSnapshot> = {}): void {
    this.health = { ...this.health, ...patch };
    const snap = this.getHealth();
    for (const cb of this.healthListeners) {
      try {
        cb(snap);
      } catch {
        // Ignore listener errors
      }
    }
  }

  getHttpBaseUrl(): string {
    return (this.getSettings().serverUrl || "").trim().replace(/\/+$/, "");
  }

  getWsUrl(): string {
    const base = this.getHttpBaseUrl();
    if (!base) return "";
    if (base.startsWith("https://")) return `wss://${base.slice(8)}/ws`;
    if (base.startsWith("http://")) return `ws://${base.slice(7)}/ws`;
    if (base.startsWith("wss://") || base.startsWith("ws://")) return base;
    return `wss://${base}/ws`;
  }

  isConfigured(): boolean {
    const s = this.getSettings();
    return Boolean(s.enabled && s.serverUrl.trim() && s.token.trim());
  }

  private getDeviceName(): string {
    const configured = this.getSettings().deviceName.trim();
    if (configured) return configured;
    return Platform.isMobile ? "android" : Platform.isMacOS ? "macos" : "desktop";
  }

  private idbName(docName: string): string {
    return `obsidian-yjs-sync:${this.app.vault.getName()}:${docName}`;
  }

  private isSessionActive(sid: number): boolean {
    return !this.destroyed && this.started && this.sessionId === sid;
  }

  async start(): Promise<void> {
    this.stop();
    this.destroyed = false;
    const sid = ++this.sessionId;
    this.ignoreRegexes = compileIgnoreMatchers(this.getSettings().ignorePatterns);

    if (!this.isConfigured()) {
      this.emitHealth({ state: "disconnected", lastError: "" });
      return;
    }

    this.started = true;
    this.emitHealth({ state: "connecting", lastError: "" });

    // Single multiplexed WebSocket shared across tree doc + all active note docs
    this.socket = new HocuspocusProviderWebsocket({
      url: this.getWsUrl(),
      connect: true,
      maxAttempts: 0, // unlimited reconnects
      delay: 1500,
      maxDelay: 30_000,
    });

    this.treeDoc = new Y.Doc();
    try {
      this.treeIdb = new IndexeddbPersistence(this.idbName(TREE_DOC_NAME), this.treeDoc);
    } catch {
      this.treeIdb = null;
    }

    this.treeProvider = new HocuspocusProvider({
      websocketProvider: this.socket,
      name: TREE_DOC_NAME,
      document: this.treeDoc,
      token: this.getSettings().token.trim(), // First-frame auth, NEVER in URL!
      onStatus: ({ status }) => {
        if (!this.isSessionActive(sid)) return;
        if (status === WebSocketStatus.Connected) {
          this.emitHealth({ state: this.treeSynced ? "connected" : "syncing", lastError: "" });
        } else if (status === WebSocketStatus.Connecting) {
          this.emitHealth({ state: "connecting" });
        } else {
          this.emitHealth({ state: "disconnected" });
        }
      },
      onAuthenticationFailed: ({ reason }) => {
        if (!this.isSessionActive(sid)) return;
        this.emitHealth({
          state: "error",
          lastError: `Authentication failed: ${reason || "invalid token"}`,
        });
      },
      onSynced: () => {
        if (!this.isSessionActive(sid)) return;
        this.treeSynced = true;
        this.emitHealth({ state: "syncing", lastError: "" });
        void this.reconcileVaultWithTree(sid).then(() => {
          if (!this.isSessionActive(sid)) return;
          this.emitHealth({ state: "connected", lastSyncedAt: Date.now() });
          this.syncOpenEditors();
        });
      },
    });

    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    filesMap.observe((event) => {
      if (!this.isSessionActive(sid)) return;
      if (event.transaction.origin === TREE_ORIGIN_LOCAL) return;

      // Capture previous paths before rebuilding indexes so remote renames move disk files cleanly
      const prevPaths = new Map<string, string>();
      for (const key of event.keysChanged) {
        const oldP = this.idToPath.get(key);
        if (oldP) prevPaths.set(key, oldP);
      }

      this.rebuildIndexes();
      for (const key of event.keysChanged) {
        const meta = filesMap.get(key);
        if (!meta) continue;
        const prevPath = prevPaths.get(meta.id);
        const norm = normalizeVaultPath(meta.path);

        // If this markdown note is ALREADY live-mounted and unchanged in path/deletion,
        // its dedicated Y.Text subscription already receives real-time updates directly!
        const live = this.activeNotes.get(meta.id);
        if (
          live &&
          live.synced &&
          meta.kind === "markdown" &&
          !meta.deleted &&
          norm === live.path &&
          (!prevPath || prevPath === norm)
        ) {
          continue;
        }
        if (meta.kind === "binary" && !meta.deleted && (!prevPath || prevPath === norm)) {
          this.enqueueBlob(() => this.applyRemoteMetaToDisk(meta, sid, prevPath));
        } else {
          this.enqueueMarkdown(norm || meta.id, () =>
            this.applyRemoteMetaToDisk(meta, sid, prevPath)
          );
        }
      }
      this.emitHealth({ lastSyncedAt: Date.now() });
    });

    document.addEventListener("visibilitychange", this.onVisibilityChangeBound);
    window.addEventListener("online", this.onOnlineBound);

    this.heartbeatTimer = window.setInterval(() => {
      if (this.isSessionActive(sid)) {
        this.reconnectIfNeeded();
      }
    }, 15_000);
  }

  stop(): void {
    this.sessionId++;
    this.started = false;
    this.treeSynced = false;
    document.removeEventListener("visibilitychange", this.onVisibilityChangeBound);
    window.removeEventListener("online", this.onOnlineBound);
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const timer of this.treeTouchTimers.values()) {
      window.clearTimeout(timer);
    }
    this.treeTouchTimers.clear();
    for (const handle of this.activeNotes.values()) {
      this.destroyNoteHandle(handle);
    }
    this.activeNotes.clear();
    this.mdQueue = [];
    this.blobQueue = [];
    this.perPathLocks.clear();
    this.dedupingIds.clear();

    try {
      this.treeProvider?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      void this.treeIdb?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      this.treeDoc?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      this.socket?.destroy();
    } catch {
      // Ignore cleanup errors
    }

    this.treeProvider = null;
    this.treeIdb = null;
    this.treeDoc = null;
    this.socket = null;
    this.pathToId.clear();
    this.idToPath.clear();
    this.caseFoldToId.clear();
    this.echo.clear();
    this.emitHealth({ state: "disconnected" });
  }

  destroy(): void {
    this.destroyed = true;
    this.stop();
    this.healthListeners.clear();
  }

  reconnectIfNeeded(): void {
    if (!this.started || !this.socket || !this.isConfigured()) return;
    if (this.health.state === "disconnected" || this.health.state === "error") {
      try {
        void this.socket.connect();
      } catch {
        // Ignore transient reconnect errors
      }
    }
  }

  // --- Live Editor Binding Helpers ---

  getLiveYTextForPath(rawPath: string): Y.Text | null {
    const norm = normalizeVaultPath(rawPath);
    if (!norm) return null;
    const fileId = this.pathToId.get(norm);
    if (!fileId) return null;
    const handle = this.activeNotes.get(fileId);
    if (!handle || !handle.synced) return null;
    return handle.doc.getText("content");
  }

  applyDiffToLiveYText(ytext: Y.Text, nextText: string, origin: string): void {
    applyMinimalDiffToYText(ytext, nextText, origin);
  }

  markLocalTextSeen(rawPath: string, text: string): void {
    const norm = normalizeVaultPath(rawPath);
    if (norm) {
      void this.echo.markTextWrite(norm, text);
    }
  }

  private isIgnoredPath(normPath: string): boolean {
    return shouldIgnorePath(normPath, this.ignoreRegexes, this.app.vault.configDir);
  }

  /**
   * Ensures a file opened or being typed in is immediately pinned and live-mounted.
   */
  ensurePathPinned(rawPath: string): void {
    if (!this.started || !this.treeSynced) return;
    const norm = normalizeVaultPath(rawPath);
    if (!norm || this.isIgnoredPath(norm)) return;
    const fileId = this.pathToId.get(norm);
    if (fileId) {
      void this.mountNote(fileId, norm, true, this.sessionId);
    }
  }

  /**
   * Debounced tree timestamp bump whenever a note is edited locally so devices that
   * do NOT currently have that note open still pull the update via __vault_tree__.
   */
  notifyNoteEdited(rawPath: string): void {
    const norm = normalizeVaultPath(rawPath);
    if (!norm) return;
    const fileId = this.pathToId.get(norm);
    if (!fileId) return;
    this.touchTreeUpdatedAt(fileId);
  }

  private touchTreeUpdatedAt(fileId: string): void {
    if (!this.treeDoc || this.destroyed) return;
    const sid = this.sessionId;
    const prevTimer = this.treeTouchTimers.get(fileId);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
    }
    const timer = window.setTimeout(() => {
      this.treeTouchTimers.delete(fileId);
      if (!this.isSessionActive(sid) || !this.treeDoc) return;
      const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
      const meta = filesMap.get(fileId);
      if (!meta || meta.deleted) return;
      this.treeDoc.transact(() => {
        filesMap.set(fileId, {
          ...meta,
          updatedAt: Date.now(),
          editedBy: this.getDeviceName(),
        });
      }, TREE_ORIGIN_LOCAL);
    }, 800);
    this.treeTouchTimers.set(fileId, timer);
  }

  syncOpenEditors(): void {
    if (!this.started || !this.treeSynced) return;
    const sid = this.sessionId;
    const openPaths = new Set<string>();
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && isMarkdownPath(activeFile.path)) {
      const norm = normalizeVaultPath(activeFile.path);
      if (norm && !this.isIgnoredPath(norm)) {
        openPaths.add(norm);
      }
    }
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.file) {
        const norm = normalizeVaultPath(leaf.view.file.path);
        if (norm && !this.isIgnoredPath(norm)) {
          openPaths.add(norm);
        }
      }
    });

    // Pin currently open notes
    for (const p of openPaths) {
      const fileId = this.pathToId.get(p);
      if (fileId) {
        void this.mountNote(fileId, p, true, sid);
      }
    }

    // Unpin & schedule idle eviction for closed notes (generous grace prevents mobile keyboard/drawer thrash)
    const idleMs = Platform.isMobile ? 15_000 : 30_000;
    for (const handle of this.activeNotes.values()) {
      if (!openPaths.has(handle.path)) {
        handle.pinned = false;
        this.scheduleIdleEviction(handle, idleMs);
      }
    }
    this.emitHealth();
  }

  // --- Local Vault Event Handlers ---

  async onLocalCreate(file: TFile): Promise<void> {
    if (!this.started || !this.treeSynced) return;
    const sid = this.sessionId;
    const norm = normalizeVaultPath(file.path);
    if (!norm || this.isIgnoredPath(norm)) return;

    if (isMarkdownPath(norm)) {
      const text = await this.app.vault.read(file);
      if (!this.isSessionActive(sid)) return;
      if (await this.echo.isSuppressedText(norm, text)) return;
      this.enqueueMarkdown(norm, () => this.upsertLocalMarkdown(norm, text, file.stat.mtime, sid));
    } else {
      this.enqueueBlob(() => this.upsertLocalBinary(file, norm, sid));
    }
  }

  async onLocalModify(file: TFile): Promise<void> {
    if (!this.started || !this.treeSynced) return;
    const sid = this.sessionId;
    const norm = normalizeVaultPath(file.path);
    if (!norm || this.isIgnoredPath(norm)) return;

    if (isMarkdownPath(norm)) {
      const text = await this.app.vault.read(file);
      if (!this.isSessionActive(sid)) return;
      if (await this.echo.isSuppressedText(norm, text)) return;
      this.enqueueMarkdown(norm, () => this.upsertLocalMarkdown(norm, text, file.stat.mtime, sid));
    } else {
      this.enqueueBlob(() => this.upsertLocalBinary(file, norm, sid));
    }
  }

  async onLocalRename(file: TFile, oldPath: string): Promise<void> {
    if (!this.started || !this.treeSynced || !this.treeDoc) return;
    const oldNorm = normalizeVaultPath(oldPath);
    const newNorm = normalizeVaultPath(file.path);
    if (oldNorm && newNorm && this.echo.isSuppressedRename(oldNorm, newNorm)) {
      return;
    }
    if (!newNorm || this.isIgnoredPath(newNorm)) {
      if (oldNorm) await this.onLocalDelete(oldNorm);
      return;
    }

    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    const existingId = oldNorm ? this.pathToId.get(oldNorm) : undefined;
    if (!existingId) {
      await this.onLocalCreate(file);
      return;
    }

    const meta = filesMap.get(existingId);
    if (!meta) {
      await this.onLocalCreate(file);
      return;
    }

    this.treeDoc.transact(() => {
      filesMap.set(existingId, {
        ...meta,
        path: newNorm,
        deleted: false,
        updatedAt: Date.now(),
        editedBy: this.getDeviceName(),
      });
    }, TREE_ORIGIN_LOCAL);

    const handle = this.activeNotes.get(existingId);
    if (handle) {
      handle.path = newNorm;
    }
    this.rebuildIndexes();
  }

  async onLocalDelete(rawPath: string): Promise<void> {
    if (!this.started || !this.treeSynced || !this.treeDoc) return;
    const norm = normalizeVaultPath(rawPath);
    if (!norm || this.isIgnoredPath(norm)) return;
    if (this.echo.isSuppressedDelete(norm)) return;

    const fileId = this.pathToId.get(norm);
    if (!fileId) return;

    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    const meta = filesMap.get(fileId);
    if (!meta || meta.deleted) return;

    this.treeDoc.transact(() => {
      filesMap.set(fileId, {
        ...meta,
        deleted: true,
        updatedAt: Date.now(),
        editedBy: this.getDeviceName(),
      });
    }, TREE_ORIGIN_LOCAL);

    const handle = this.activeNotes.get(fileId);
    if (handle) {
      this.activeNotes.delete(fileId);
      this.destroyNoteHandle(handle);
    }
    this.rebuildIndexes();
  }

  // --- Core Tree & File Reconciliation ---

  private rebuildIndexes(): void {
    this.pathToId.clear();
    this.idToPath.clear();
    this.caseFoldToId.clear();
    if (!this.treeDoc) return;
    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    const sid = this.sessionId;

    // Newest updatedAt wins the canonical path so stale reconnecting devices never hijack live notes
    const active = [...filesMap.values()]
      .filter((m) => m && !m.deleted && normalizeVaultPath(m.path))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

    const collisions: Array<{ winnerId: string; loserId: string; norm: string }> = [];

    for (const meta of active) {
      const norm = normalizeVaultPath(meta.path)!;
      const folded = caseFoldPath(norm);
      const winnerId = this.caseFoldToId.get(folded);
      if (winnerId && winnerId !== meta.id) {
        if (!this.dedupingIds.has(meta.id)) {
          this.dedupingIds.add(meta.id);
          collisions.push({ winnerId, loserId: meta.id, norm });
        }
      } else {
        this.pathToId.set(norm, meta.id);
        this.idToPath.set(meta.id, norm);
        this.caseFoldToId.set(folded, meta.id);
      }
    }

    // Resolve duplicate fileIds asynchronously by comparing actual content instead of blindly creating conflict files
    if (this.treeSynced && collisions.length > 0) {
      for (const item of collisions) {
        this.enqueueMarkdown(item.norm, () =>
          this.reconcileDuplicateFileId(item.winnerId, item.loserId, sid)
        );
      }
    }
  }

  private async reconcileDuplicateFileId(
    winnerId: string,
    loserId: string,
    sid: number
  ): Promise<void> {
    try {
      if (!this.treeDoc || !this.isSessionActive(sid)) return;
      const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
      const winner = filesMap.get(winnerId);
      const loser = filesMap.get(loserId);
      if (!winner || !loser || winner.deleted || loser.deleted) return;

      const winnerNorm = normalizeVaultPath(winner.path);
      const loserNorm = normalizeVaultPath(loser.path);
      if (!winnerNorm || !loserNorm || caseFoldPath(winnerNorm) !== caseFoldPath(loserNorm)) {
        return;
      }

      const markLoserDeleted = () => {
        if (!this.treeDoc || !this.isSessionActive(sid)) return;
        const latestLoser = filesMap.get(loserId);
        if (!latestLoser || latestLoser.deleted) return;
        this.treeDoc.transact(() => {
          filesMap.set(loserId, {
            ...latestLoser,
            deleted: true,
            updatedAt: Date.now(),
            editedBy: this.getDeviceName(),
          });
        }, TREE_ORIGIN_LOCAL);
        const loserHandle = this.activeNotes.get(loserId);
        if (loserHandle) {
          this.activeNotes.delete(loserId);
          this.destroyNoteHandle(loserHandle);
        }
      };

      const renameLoserToConflict = () => {
        if (!this.treeDoc || !this.isSessionActive(sid)) return;
        const latestLoser = filesMap.get(loserId);
        if (!latestLoser || latestLoser.deleted) return;
        const renamed = buildConflictPath(
          loserNorm,
          latestLoser.editedBy || latestLoser.id.slice(0, 6),
          this.caseFoldToId
        );
        this.treeDoc.transact(() => {
          filesMap.set(loserId, {
            ...latestLoser,
            path: renamed,
            updatedAt: Date.now(),
          });
        }, TREE_ORIGIN_LOCAL);
        this.health.conflictCount++;
      };

      if (loser.kind === "binary") {
        if (!loser.hash || loser.hash === winner.hash) {
          markLoserDeleted();
        } else {
          renameLoserToConflict();
        }
        this.rebuildIndexes();
        this.emitHealth();
        return;
      }

      // Markdown collision: compare actual Y.Text content before ever creating a conflict file
      const winnerHandle = await this.mountNote(
        winnerId,
        winnerNorm,
        this.isPathOpenInEditor(winnerNorm),
        sid
      );
      const loserHandle = await this.mountNote(loserId, loserNorm, false, sid);
      if (!this.isSessionActive(sid)) return;

      const winnerText = winnerHandle?.synced ? winnerHandle.doc.getText("content").toString() : "";
      const loserText = loserHandle?.synced ? loserHandle.doc.getText("content").toString() : "";

      if (
        loserText.trim().length === 0 ||
        loserText === winnerText ||
        (winnerText.trim().length > 0 && loserText.split(winnerText).join("").trim() === "")
      ) {
        // Loser is empty, identical, or an accidental repeated copy -> silently discard duplicate ID
        markLoserDeleted();
      } else if (winnerText.trim().length === 0 && winnerHandle?.synced) {
        // Winner was empty while loser had real content -> rescue content into winner and delete loser ID
        applyMinimalDiffToYText(winnerHandle.doc.getText("content"), loserText, ORIGIN_DISK_SYNC);
        markLoserDeleted();
      } else {
        renameLoserToConflict();
      }

      if (winnerHandle && !winnerHandle.pinned) {
        this.scheduleIdleEviction(winnerHandle);
      }
      if (loserHandle && !loserHandle.pinned && this.activeNotes.has(loserId)) {
        this.scheduleIdleEviction(loserHandle);
      }
      this.rebuildIndexes();
      this.emitHealth();
    } finally {
      this.dedupingIds.delete(loserId);
    }
  }

  async reconcileVaultWithTree(sid: number = this.sessionId): Promise<void> {
    if (!this.treeDoc || !this.isSessionActive(sid)) return;
    this.rebuildIndexes();

    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    const localFiles = new Map<string, TFile>();

    for (const f of this.app.vault.getFiles()) {
      const norm = normalizeVaultPath(f.path);
      if (!norm || this.isIgnoredPath(norm)) continue;
      localFiles.set(norm, f);
    }

    // 1. Pull/reconcile remote entries (Markdown FIRST, then binaries smallest-first)
    const remoteEntries = [...filesMap.values()].filter((m) => Boolean(m));
    remoteEntries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "markdown" ? -1 : 1;
      return (a.size || 0) - (b.size || 0);
    });

    for (const meta of remoteEntries) {
      const norm = normalizeVaultPath(meta.path);
      if (!norm || this.isIgnoredPath(norm)) continue;

      if (meta.deleted) {
        const local = localFiles.get(norm);
        if (local) {
          // Remove from localFiles so missingLocal does NOT resurrect deleted files!
          localFiles.delete(norm);
          if (local.stat.mtime > meta.updatedAt + 2000) {
            // Locally edited after remote deletion -> preserve by re-uploading
            if (isMarkdownPath(norm)) {
              this.enqueueMarkdown(norm, async () => {
                if (!this.isSessionActive(sid)) return;
                const text = await this.app.vault.read(local);
                await this.upsertLocalMarkdown(norm, text, local.stat.mtime, sid);
              });
            } else {
              this.enqueueBlob(() => this.upsertLocalBinary(local, norm, sid));
            }
          } else {
            // Remote deletion is newer -> trash stale local file cleanly
            this.enqueueMarkdown(norm, async () => {
              if (!this.isSessionActive(sid)) return;
              const cur = this.app.vault.getAbstractFileByPath(normalizePath(norm));
              if (cur instanceof TFile && cur.stat.mtime <= meta.updatedAt + 2000) {
                this.echo.markDelete(norm);
                await this.app.fileManager.trashFile(cur);
              }
            });
          }
        }
        continue;
      }

      if (meta.kind === "binary") {
        this.enqueueBlob(() => this.applyRemoteMetaToDisk(meta, sid));
      } else {
        this.enqueueMarkdown(norm, () => this.applyRemoteMetaToDisk(meta, sid));
      }
    }

    // 2. Push local files not yet in remote tree (Markdown fast lane, binaries smallest-first slow lane)
    const missingLocal = [...localFiles.entries()].filter(([norm]) => !this.pathToId.has(norm));
    missingLocal.sort(([normA, fileA], [normB, fileB]) => {
      const mdA = isMarkdownPath(normA) ? 0 : 1;
      const mdB = isMarkdownPath(normB) ? 0 : 1;
      if (mdA !== mdB) return mdA - mdB;
      return fileA.stat.size - fileB.stat.size;
    });

    for (const [norm, file] of missingLocal) {
      if (isMarkdownPath(norm)) {
        this.enqueueMarkdown(norm, async () => {
          if (!this.isSessionActive(sid)) return;
          const text = await this.app.vault.read(file);
          await this.upsertLocalMarkdown(norm, text, file.stat.mtime, sid);
        });
      } else {
        this.enqueueBlob(() => this.upsertLocalBinary(file, norm, sid));
      }
    }
  }

  private async upsertLocalMarkdown(
    normPath: string,
    text: string,
    mtime: number,
    sid: number = this.sessionId
  ): Promise<void> {
    if (!this.treeDoc || !this.isSessionActive(sid)) return;
    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    let fileId = this.pathToId.get(normPath) || this.caseFoldToId.get(caseFoldPath(normPath));

    if (!fileId) {
      fileId = randomId(10);
      this.treeDoc.transact(() => {
        filesMap.set(fileId!, {
          id: fileId!,
          path: normPath,
          kind: "markdown",
          deleted: false,
          updatedAt: mtime || Date.now(),
          editedBy: this.getDeviceName(),
        });
      }, TREE_ORIGIN_LOCAL);
      this.rebuildIndexes();
    } else {
      const prev = filesMap.get(fileId);
      if (prev && prev.deleted) {
        this.treeDoc.transact(() => {
          filesMap.set(fileId!, {
            ...prev,
            path: normPath,
            deleted: false,
            updatedAt: Date.now(),
            editedBy: this.getDeviceName(),
          });
        }, TREE_ORIGIN_LOCAL);
      }
    }

    const existing = this.activeNotes.get(fileId);
    if (existing && existing.synced) {
      const changed = applyMinimalDiffToYText(
        existing.doc.getText("content"),
        text,
        ORIGIN_DISK_SYNC
      );
      if (changed) this.touchTreeUpdatedAt(fileId);
      this.emitHealth({ lastSyncedAt: Date.now() });
      return;
    }

    // Lazily mount note, apply minimal diff, let Hocuspocus flush, then evict if not pinned
    const handle = await this.mountNote(fileId, normPath, this.isPathOpenInEditor(normPath), sid);
    if (!handle || !handle.synced || !this.isSessionActive(sid)) return;

    const changed = applyMinimalDiffToYText(handle.doc.getText("content"), text, ORIGIN_DISK_SYNC);
    if (changed) this.touchTreeUpdatedAt(fileId);
    this.emitHealth({ lastSyncedAt: Date.now() });
    this.scheduleIdleEviction(handle);
  }

  private async upsertLocalBinary(
    file: TFile,
    normPath: string,
    sid: number = this.sessionId
  ): Promise<void> {
    if (!this.treeDoc || !this.isSessionActive(sid)) return;
    const maxBytes = Math.max(1, this.getSettings().maxAttachmentMB || 50) * 1024 * 1024;
    if (file.stat.size > maxBytes) {
      return;
    }
    const buf = await this.app.vault.readBinary(file);
    if (!this.isSessionActive(sid)) return;
    const hash = await sha256Hex(buf);
    if (this.echo.isSuppressedHash(normPath, hash)) return;

    await this.blobs.upload(hash, buf);
    if (!this.isSessionActive(sid) || !this.treeDoc) return;

    const filesMap = this.treeDoc.getMap<VaultFileMeta>("files");
    const fileId =
      this.pathToId.get(normPath) || this.caseFoldToId.get(caseFoldPath(normPath)) || randomId(10);
    this.treeDoc.transact(() => {
      filesMap.set(fileId, {
        id: fileId,
        path: normPath,
        kind: "binary",
        hash,
        size: buf.byteLength,
        deleted: false,
        updatedAt: Date.now(),
        editedBy: this.getDeviceName(),
      });
    }, TREE_ORIGIN_LOCAL);
    this.rebuildIndexes();
    this.emitHealth({ lastSyncedAt: Date.now() });
  }

  private async preserveLocalConflictCopy(
    norm: string,
    existing: TFile,
    isMarkdown: boolean
  ): Promise<void> {
    const conflictPath = buildConflictPath(norm, this.getDeviceName(), this.caseFoldToId);
    const vaultConflictPath = normalizePath(conflictPath);
    if (this.app.vault.getAbstractFileByPath(vaultConflictPath)) return;
    if (isMarkdown) {
      const localText = await this.app.vault.read(existing);
      if (localText.trim().length === 0) return;
      await this.ensureParentFolders(conflictPath);
      await this.app.vault.create(vaultConflictPath, localText);
    } else {
      const localBuf = await this.app.vault.readBinary(existing);
      if (localBuf.byteLength === 0) return;
      await this.ensureParentFolders(conflictPath);
      await this.app.vault.createBinary(vaultConflictPath, localBuf);
    }
    this.health.conflictCount++;
    this.emitHealth();
  }

  private async applyRemoteMetaToDisk(
    meta: VaultFileMeta,
    sid: number = this.sessionId,
    prevPath?: string
  ): Promise<void> {
    if (!this.isSessionActive(sid) || !this.treeDoc) return;
    // Always read the latest metadata for this ID in case a rename/delete happened while queued
    const latest = this.treeDoc.getMap<VaultFileMeta>("files").get(meta.id) || meta;
    const norm = normalizeVaultPath(latest.path);
    if (!norm || this.isIgnoredPath(norm)) return;
    meta = latest;

    // Handle remote rename: move/remove old disk path before writing new content
    if (prevPath && prevPath !== norm && !meta.deleted) {
      const oldAbstract = this.app.vault.getAbstractFileByPath(normalizePath(prevPath));
      const newAbstract = this.app.vault.getAbstractFileByPath(normalizePath(norm));
      if (oldAbstract instanceof TFile) {
        const liveHandle = this.activeNotes.get(meta.id);
        if (liveHandle) liveHandle.path = norm;
        if (!newAbstract) {
          await this.ensureParentFolders(norm);
          this.echo.markRename(prevPath, norm);
          await this.app.vault.rename(oldAbstract, normalizePath(norm));
        } else {
          this.echo.markDelete(prevPath);
          await this.app.fileManager.trashFile(oldAbstract);
        }
      }
    }

    const existing = this.app.vault.getAbstractFileByPath(normalizePath(norm));

    if (meta.deleted) {
      if (existing instanceof TFile && existing.stat.mtime <= meta.updatedAt + 2000) {
        this.echo.markDelete(norm);
        await this.app.fileManager.trashFile(existing);
      }
      return;
    }

    if (meta.kind === "binary" && meta.hash) {
      if (existing instanceof TFile) {
        const localBuf = await this.app.vault.readBinary(existing);
        if (!this.isSessionActive(sid)) return;
        const localHash = await sha256Hex(localBuf);
        if (localHash === meta.hash) return;
        // Preserve divergent offline local binary edit instead of silently overwriting
        if (existing.stat.mtime > meta.updatedAt + 2000) {
          await this.preserveLocalConflictCopy(norm, existing, false);
        }
      }
      const data = await this.blobs.download(meta.hash);
      if (!this.isSessionActive(sid)) return;
      this.echo.markBinaryHash(norm, meta.hash);
      await this.ensureParentFolders(norm);
      if (existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, data);
      } else {
        await this.app.vault.createBinary(normalizePath(norm), data);
      }
      return;
    }

    if (meta.kind === "markdown") {
      const handle = await this.mountNote(meta.id, norm, this.isPathOpenInEditor(norm), sid);
      if (!handle || !handle.synced || !this.isSessionActive(sid)) return;
      const remoteText = handle.doc.getText("content").toString();

      if (existing instanceof TFile) {
        const localText = await this.app.vault.read(existing);
        if (!this.isSessionActive(sid)) return;
        if (localText !== remoteText) {
          if (remoteText.length === 0 && localText.length > 0) {
            // Only seed empty remote doc if we created it or enough time elapsed (avoids 2x concurrent seeding)
            if (meta.editedBy === this.getDeviceName() || Date.now() - meta.updatedAt > 15_000) {
              applyMinimalDiffToYText(handle.doc.getText("content"), localText, ORIGIN_DISK_SYNC);
            }
          } else {
            // If local file was modified offline AFTER remote timestamp, preserve conflict copy first
            if (existing.stat.mtime > meta.updatedAt + 2000) {
              await this.preserveLocalConflictCopy(norm, existing, true);
            }
            await this.writeRemoteMarkdownToDisk(norm, remoteText, sid);
          }
        }
      } else {
        await this.writeRemoteMarkdownToDisk(norm, remoteText, sid);
      }

      if (!handle.pinned) {
        this.scheduleIdleEviction(handle);
      }
    }
  }

  private isPathOpenInEditor(normPath: string): boolean {
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && normalizeVaultPath(activeFile.path) === normPath) {
      return true;
    }
    let found = false;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.file) {
        if (normalizeVaultPath(leaf.view.file.path) === normPath) {
          found = true;
        }
      }
    });
    return found;
  }

  private async mountNote(
    fileId: string,
    normPath: string,
    pinned: boolean,
    sid: number = this.sessionId
  ): Promise<ActiveNoteHandle | null> {
    if (!this.socket || !this.isSessionActive(sid)) return null;

    const existing = this.activeNotes.get(fileId);
    if (existing) {
      existing.path = normPath;
      if (pinned) {
        existing.pinned = true;
        if (existing.idleTimer !== null) {
          window.clearTimeout(existing.idleTimer);
          existing.idleTimer = null;
        }
      }
      if (existing.synced) return existing;
      const ok = await existing.syncPromise;
      return ok && this.isSessionActive(sid) ? existing : null;
    }

    const doc = new Y.Doc();
    const docName = `note:${fileId}`;
    // Only persist pinned (open/edited) notes in IndexedDB; ephemeral background transfers skip IDB for speed & low RAM
    let idb: IndexeddbPersistence | null = null;
    if (pinned) {
      try {
        idb = new IndexeddbPersistence(this.idbName(docName), doc);
      } catch {
        idb = null;
      }
    }

    const ytext = doc.getText("content");
    let settleSync: ((ok: boolean) => void) | null = null;
    let timeoutId: number | null = null;

    const syncPromise = new Promise<boolean>((resolve) => {
      settleSync = (ok: boolean) => {
        if (timeoutId !== null) {
          window.clearTimeout(timeoutId);
          timeoutId = null;
        }
        const fn = settleSync;
        settleSync = null;
        if (fn) resolve(ok);
      };
      timeoutId = window.setTimeout(() => {
        settleSync?.(false);
      }, 8000);
    });

    const handle: ActiveNoteHandle = {
      fileId,
      path: normPath,
      doc,
      provider: null as unknown as HocuspocusProvider,
      idb,
      synced: false,
      syncPromise,
      cancelSync: () => settleSync?.(false),
      pinned,
      idleTimer: null,
      diskFlushTimer: null,
      cleanupObserver: () => {},
    };

    const observer = (event: Y.YTextEvent) => {
      if (!handle.synced || !this.isSessionActive(sid)) return;
      // Ignore both local CM6 edits AND local disk-sync diffs to prevent echo loops
      if (
        event.transaction.origin === ORIGIN_CM6_LOCAL ||
        event.transaction.origin === ORIGIN_DISK_SYNC
      ) {
        return;
      }
      const nextText = ytext.toString();

      // Patch any open CM6 EditorView immediately (preserves cursor & live preview!)
      void this.patchOpenViews(handle.path, nextText);

      // Debounce disk write for closed/background notes
      if (handle.diskFlushTimer !== null) {
        window.clearTimeout(handle.diskFlushTimer);
      }
      handle.diskFlushTimer = window.setTimeout(() => {
        handle.diskFlushTimer = null;
        if (!this.isSessionActive(sid)) return;
        void this.writeRemoteMarkdownToDisk(handle.path, ytext.toString(), sid);
      }, 400);
    };
    ytext.observe(observer);
    handle.cleanupObserver = () => ytext.unobserve(observer);

    const provider = new HocuspocusProvider({
      websocketProvider: this.socket,
      name: docName,
      document: doc,
      token: this.getSettings().token.trim(),
      onSynced: () => {
        if (!this.isSessionActive(sid)) {
          settleSync?.(false);
          return;
        }
        handle.synced = true;
        if (handle.pinned) {
          const remoteText = ytext.toString();
          if (remoteText.length > 0) {
            void this.patchOpenViews(handle.path, remoteText);
          }
        }
        settleSync?.(true);
      },
    });
    handle.provider = provider;

    this.activeNotes.set(fileId, handle);
    this.emitHealth();

    // Fail closed on 8s timeout: NEVER mark an unsynced empty doc as synced!
    const ok = await syncPromise;
    if (!ok || !handle.synced || !this.isSessionActive(sid)) {
      if (!handle.pinned && this.activeNotes.get(fileId) === handle) {
        this.activeNotes.delete(fileId);
        this.destroyNoteHandle(handle);
        this.emitHealth();
      }
      return null;
    }

    return handle;
  }

  private scheduleIdleEviction(handle: ActiveNoteHandle, customDelayMs?: number): void {
    if (handle.pinned) return;
    if (handle.idleTimer !== null) {
      window.clearTimeout(handle.idleTimer);
    }
    const delay = customDelayMs ?? (Platform.isMobile ? 1500 : 2200);
    handle.idleTimer = window.setTimeout(() => {
      handle.idleTimer = null;
      if (handle.pinned || this.destroyed) return;
      // Do NOT evict a handle that still has unsynced local changes waiting for server ack!
      const hasUnsynced = Boolean(
        (handle.provider as unknown as { hasUnsyncedChanges?: boolean })?.hasUnsyncedChanges
      );
      if (hasUnsynced) {
        this.scheduleIdleEviction(handle, 3000);
        return;
      }
      if (this.activeNotes.get(handle.fileId) === handle) {
        this.activeNotes.delete(handle.fileId);
        this.destroyNoteHandle(handle);
        this.emitHealth();
      }
    }, delay);
  }

  private destroyNoteHandle(handle: ActiveNoteHandle): void {
    handle.cancelSync();
    if (handle.idleTimer !== null) {
      window.clearTimeout(handle.idleTimer);
      handle.idleTimer = null;
    }
    if (handle.diskFlushTimer !== null) {
      window.clearTimeout(handle.diskFlushTimer);
      handle.diskFlushTimer = null;
    }
    try {
      handle.cleanupObserver();
    } catch {
      // Ignore cleanup errors
    }
    try {
      handle.provider?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      void handle.idb?.destroy();
    } catch {
      // Ignore cleanup errors
    }
    try {
      handle.doc.destroy();
    } catch {
      // Ignore cleanup errors
    }
  }

  private async patchOpenViews(normPath: string, targetText: string): Promise<void> {
    await this.echo.markTextWrite(normPath, targetText);
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.file) {
        if (normalizeVaultPath(leaf.view.file.path) === normPath) {
          const cm = (leaf.view.editor as unknown as { cm?: EditorView })?.cm;
          if (cm) {
            patchEditorViewToText(cm, targetText);
          }
        }
      }
    });
  }

  private async writeRemoteMarkdownToDisk(
    normPath: string,
    text: string,
    sid: number = this.sessionId
  ): Promise<void> {
    if (!this.isSessionActive(sid)) return;
    const vaultPath = normalizePath(normPath);
    const existing = this.app.vault.getAbstractFileByPath(vaultPath);

    await this.echo.markTextWrite(normPath, text);
    if (!this.isSessionActive(sid)) return;
    if (existing instanceof TFile) {
      const current = await this.app.vault.read(existing);
      if (current === text) return;
      await this.app.vault.modify(existing, text);
    } else {
      await this.ensureParentFolders(normPath);
      await this.app.vault.create(vaultPath, text);
    }
  }

  private async ensureParentFolders(normPath: string): Promise<void> {
    const parts = normPath.split("/");
    parts.pop();
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const p = normalizePath(cur);
      const existing = this.app.vault.getAbstractFileByPath(p);
      if (!existing) {
        try {
          await this.app.vault.createFolder(p);
        } catch {
          if (!(this.app.vault.getAbstractFileByPath(p) instanceof TFolder)) {
            throw new Error(`Cannot create folder ${p}`);
          }
        }
      }
    }
  }

  /**
   * Fast lane exclusively for Markdown notes, folders, and metadata ops so large
   * binary attachments never block new folders or notes from syncing immediately.
   * Operations on the same normalized path are serialized to prevent race conditions.
   */
  private enqueueMarkdown(pathKey: string, task: () => Promise<void>): void {
    const wrapped = () => {
      const prev = this.perPathLocks.get(pathKey) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(() => task())
        .finally(() => {
          if (this.perPathLocks.get(pathKey) === next) {
            this.perPathLocks.delete(pathKey);
          }
        });
      this.perPathLocks.set(pathKey, next);
      return next;
    };
    this.mdQueue.push(wrapped);
    this.emitHealth();
    void this.drainMarkdownQueue();
  }

  /**
   * Dedicated background lane for binary attachments (images, PDFs, videos).
   */
  private enqueueBlob(task: () => Promise<void>): void {
    this.blobQueue.push(task);
    this.emitHealth();
    void this.drainBlobQueue();
  }

  private async drainMarkdownQueue(): Promise<void> {
    const concurrency = Platform.isMobile ? 2 : 4;
    while (this.mdRunning < concurrency && this.mdQueue.length > 0 && !this.destroyed) {
      const job = this.mdQueue.shift()!;
      this.mdRunning++;
      this.emitHealth();
      try {
        await job();
      } catch (err: unknown) {
        console.warn("[yjs-realtime-sync] markdown sync task error:", err);
        const msg = err instanceof Error ? err.message : String(err);
        this.emitHealth({ lastError: msg });
      } finally {
        this.mdRunning--;
        this.emitHealth({ lastSyncedAt: Date.now() });
      }
    }
  }

  private async drainBlobQueue(): Promise<void> {
    const concurrency = Platform.isMobile ? 1 : 2;
    while (this.blobRunning < concurrency && this.blobQueue.length > 0 && !this.destroyed) {
      const job = this.blobQueue.shift()!;
      this.blobRunning++;
      this.emitHealth();
      try {
        await job();
      } catch (err: unknown) {
        console.warn("[yjs-realtime-sync] attachment sync task error:", err);
        const msg = err instanceof Error ? err.message : String(err);
        this.emitHealth({ lastError: msg });
      } finally {
        this.blobRunning--;
        this.emitHealth({ lastSyncedAt: Date.now() });
      }
    }
  }
}
