import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type YjsSyncPlugin from "./main";

export class YjsSyncSettingTab extends PluginSettingTab {
  private unsubLiveHealth: (() => void) | null = null;
  private refreshTimer: number | null = null;

  constructor(app: App, private plugin: YjsSyncPlugin) {
    super(app, plugin);
  }

  hide(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.unsubLiveHealth?.();
    this.unsubLiveHealth = null;
  }

  display(): void {
    this.hide();
    const { containerEl } = this;
    containerEl.empty();

    const healthBox = containerEl.createDiv({ cls: "yjs-sync-health-box" });
    const renderHealthBox = () => {
      const health = this.plugin.engine.getHealth();
      healthBox.empty();
      healthBox.createDiv({
        text: `Status: ${health.state} | Tracked files: ${health.trackedFiles} | Pending queue: ${health.pendingJobs} | Active docs: ${health.activeDocs} | Conflicts: ${health.conflictCount}`,
      });
      if (health.lastSyncedAt > 0) {
        healthBox.createDiv({
          text: `Last synced: ${new Date(health.lastSyncedAt).toLocaleString()}`,
        });
      }
      if (health.lastError) {
        healthBox.createDiv({ text: `Last error: ${health.lastError}` });
      }
    };
    renderHealthBox();
    this.unsubLiveHealth = this.plugin.engine.onHealthChange(() => renderHealthBox());

    new Setting(containerEl).setName("Connection").setHeading();

    new Setting(containerEl)
      .setName("Enable real-time sync")
      .setDesc("Toggle WebSocket CRDT synchronization on or off for this vault.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enabled).onChange(async (value) => {
          this.plugin.settings.enabled = value;
          await this.plugin.saveSettings();
          await this.plugin.restartEngine();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Base HTTPS URL of your self-hosted sync server (for example, https://sync.example.com).")
      .addText((text) =>
        text
          .setPlaceholder("https://sync.example.com")
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (value) => {
            this.plugin.settings.serverUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Sync token")
      .setDesc("Authentication token from your server Web Console (never sent in URL query strings).")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setValue(this.plugin.settings.token).onChange(async (value) => {
          this.plugin.settings.token = value.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Short identifier used for deterministic conflict filenames (for example, macbook, win-pc, android).")
      .addText((text) =>
        text
          .setPlaceholder("win-pc")
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Filters and limits").setHeading();

    new Setting(containerEl)
      .setName("Extra ignore regex patterns")
      .setDesc(
        `Optional comma or newline separated regexes to exclude from sync (${this.app.vault.configDir}/, .git/, and .trash/ are always excluded).`
      )
      .addTextArea((ta) =>
        ta
          .setPlaceholder("^tmp/, \\.bak$")
          .setValue(this.plugin.settings.ignorePatterns)
          .onChange(async (value) => {
            this.plugin.settings.ignorePatterns = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max attachment size (MB)")
      .setDesc("Binary files larger than this limit are skipped.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxAttachmentMB))
          .onChange(async (value) => {
            const n = Number(value);
            if (Number.isFinite(n) && n >= 1 && n <= 500) {
              this.plugin.settings.maxAttachmentMB = n;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Actions")
      .setDesc("Apply connection settings, test server health, or trigger an immediate server backup export.")
      .addButton((btn) =>
        btn
          .setButtonText("Reconnect and sync")
          .setCta()
          .onClick(async () => {
            await this.plugin.restartEngine();
            new Notice("Yjs Sync reconnecting...");
            if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
            this.refreshTimer = window.setTimeout(() => {
              this.refreshTimer = null;
              if (this.containerEl.isConnected) this.display();
            }, 1200);
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Test server").onClick(async () => {
          try {
            const st = await this.plugin.engine.getBlobClient().fetchStatus();
            new Notice(
              `Server OK | Docs: ${st.store?.documentCount ?? 0} | Blobs: ${st.blobs?.blobCount ?? 0} | RSS: ${st.memoryRssMB ?? "?"} MB`,
              5000
            );
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(`Server check failed: ${msg}`, 6000);
          }
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Backup now").onClick(async () => {
          try {
            const res = await this.plugin.engine.getBlobClient().triggerExport();
            new Notice(
              `Export complete: ${res.stats?.notes ?? 0} notes (Git pushed: ${Boolean(res.stats?.gitPushed)}).`,
              5000
            );
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            new Notice(`Export failed: ${msg}`, 6000);
          }
        })
      );
  }
}
