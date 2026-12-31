import { Notice, Plugin, TFile } from "obsidian";
import { createYjsEditorExtension } from "./editor-binding";
import { YjsSyncSettingTab } from "./settings";
import { YjsSyncEngine } from "./sync-engine";
import { DEFAULT_SETTINGS, SyncHealthSnapshot, YjsSyncSettings } from "./types";

export default class YjsSyncPlugin extends Plugin {
  settings: YjsSyncSettings = { ...DEFAULT_SETTINGS };
  engine!: YjsSyncEngine;
  private statusEl: HTMLElement | null = null;
  private ribbonEl: HTMLElement | null = null;
  private unsubHealth: (() => void) | null = null;
  private hadBulkSync = false;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.engine = new YjsSyncEngine(this.app, () => this.settings);
    this.registerEditorExtension(createYjsEditorExtension(() => this.engine));
    this.addSettingTab(new YjsSyncSettingTab(this.app, this));

    const showStatusNotice = () => {
      const h = this.engine.getHealth();
      const timeStr = h.lastSyncedAt ? new Date(h.lastSyncedAt).toLocaleTimeString() : "never";
      const queueText = h.pendingJobs > 0 ? ` | Pending: ${h.pendingJobs}` : "";
      new Notice(
        `Yjs Sync: ${h.state}${queueText}\nTracked files: ${h.trackedFiles} | Active docs: ${h.activeDocs} | Conflicts: ${h.conflictCount}\nLast synced: ${timeStr}${h.lastError ? `\nError: ${h.lastError}` : ""}`,
        5000
      );
    };

    // Ribbon icon works on both desktop and mobile (status bar is desktop-only)
    this.ribbonEl = this.addRibbonIcon("cloud", "Yjs real-time sync status", showStatusNotice);
    this.ribbonEl.addClass("yjs-sync-ribbon");

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("yjs-sync-status");
    this.registerDomEvent(this.statusEl, "click", showStatusNotice);

    this.unsubHealth = this.engine.onHealthChange((snap) => this.renderStatus(snap));

    this.addCommand({
      id: "reconnect",
      name: "Reconnect and reconcile vault",
      callback: () => void this.restartEngine(),
    });

    this.addCommand({
      id: "trigger-server-backup",
      name: "Trigger server backup now",
      callback: async () => {
        try {
          const res = await this.engine.getBlobClient().triggerExport();
          new Notice(`Server backup done (${res.stats?.notes ?? 0} notes).`);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`Backup failed: ${msg}`);
        }
      },
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (file instanceof TFile) void this.engine.onLocalCreate(file);
        })
      );
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (file instanceof TFile) void this.engine.onLocalModify(file);
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          if (file instanceof TFile) void this.engine.onLocalRename(file, oldPath);
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file instanceof TFile) void this.engine.onLocalDelete(file.path);
        })
      );
      this.registerEvent(
        this.app.workspace.on("file-open", () => {
          this.engine.syncOpenEditors();
        })
      );
      this.registerEvent(
        this.app.workspace.on("layout-change", () => {
          this.engine.syncOpenEditors();
        })
      );

      void this.engine.start();
    });
  }

  onunload(): void {
    this.unsubHealth?.();
    this.unsubHealth = null;
    this.engine?.destroy();
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<YjsSyncSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async restartEngine(): Promise<void> {
    await this.engine.start();
  }

  private renderStatus(snap: SyncHealthSnapshot): void {
    const dotClass =
      snap.state === "connected"
        ? "is-connected"
        : snap.state === "syncing" || snap.state === "connecting"
          ? "is-syncing"
          : "is-disconnected";

    if (snap.pendingJobs >= 5) {
      this.hadBulkSync = true;
    } else if (this.hadBulkSync && snap.state === "connected" && snap.pendingJobs === 0) {
      this.hadBulkSync = false;
      new Notice(`Yjs Sync finished (${snap.trackedFiles} tracked files).`, 4000);
    }

    if (this.ribbonEl) {
      this.ribbonEl.removeClass("is-connected", "is-syncing", "is-disconnected");
      this.ribbonEl.addClass(dotClass);
      const tip =
        snap.state === "connected"
          ? `Yjs Sync connected (${snap.trackedFiles} files)`
          : snap.state === "syncing"
            ? `Yjs Sync syncing (${snap.pendingJobs} pending)`
            : `Yjs Sync: ${snap.state}`;
      this.ribbonEl.setAttribute("aria-label", tip);
    }

    if (!this.statusEl) return;
    this.statusEl.empty();

    this.statusEl.createSpan({ cls: `yjs-sync-dot ${dotClass}` });
    const label =
      snap.state === "connected"
        ? `Yjs (${snap.trackedFiles})`
        : snap.state === "syncing"
          ? snap.pendingJobs > 0
            ? `Yjs syncing (${snap.pendingJobs})...`
            : "Yjs syncing..."
          : snap.state === "connecting"
            ? "Yjs connecting..."
            : snap.state === "error"
              ? "Yjs error"
              : "Yjs offline";

    this.statusEl.createSpan({
      text: snap.conflictCount > 0 ? `${label} (${snap.conflictCount} conflicts)` : label,
    });
  }
}
