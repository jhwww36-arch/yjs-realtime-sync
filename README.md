# Yjs Real-Time Sync

Self-hosted, single-owner **Yjs CRDT real-time sync** plugin for Obsidian across **macOS, Windows, and Android**.

![Yjs Real-Time Sync cross-device architecture](./docs/images/hero-sync-flow.jpg)

> **Companion Server**: This repository contains **only the Obsidian plugin** (formatted for the Obsidian Community Plugin Directory). Deploy the lightweight self-hosted backend from **[yjs-sync-server](https://github.com/jhwww36-arch/yjs-sync-server)** in one command with Docker and a built-in Web Management Console.

---

## Features

- **Character-level real-time CRDT sync (`.md`)**: Concurrent edits across desktop and mobile merge automatically via Yjs `Y.Text` with direct CodeMirror 6 editor patching (preserving cursor position, Live Preview, and Properties UI).
- **Dual-lane sync queues**: Markdown notes and new folders travel on a dedicated fast lane, while binary attachments (images, PDFs, audio) sync asynchronously on a separate content-addressed `/blobs/:sha256` lane so large uploads never stall note editing.
- **Mobile-first efficiency (`isDesktopOnly: false`)**: Pure browser bundle using a single multiplexed WebSocket connection, lazy note mounting, and bounded idle memory eviction.
- **Safe offline & conflict handling**:
  - Offline deletions and remote renames reconcile without zombie resurrection or duplicate files.
  - Divergent offline edits are preserved with deterministic, non-stacking conflict copies rather than silently overwritten.
  - Cross-OS path normalization (macOS NFD to NFC, case-collision resolution, Windows reserved-name protection).
- **Strict `.obsidian/` isolation**: Never CRDT-merges `.obsidian/`, `.git/`, `.trash/`, or local search indexes.

---

## How It Works

```mermaid
flowchart LR
  Mac["macOS Obsidian"] <-->|"WSS (Yjs CRDT) + HTTPS Blobs"| Srv["yjs-sync-server (Self-Hosted)"]
  Win["Windows Obsidian"] <-->|"WSS (Yjs CRDT) + HTTPS Blobs"| Srv
  And["Android Obsidian"] <-->|"WSS (Yjs CRDT) + HTTPS Blobs"| Srv
  Srv -->|"One-Way Export"| Git["Plaintext Markdown Mirror / Git Backup"]
  Srv -->|"Built-in Web Console (/)"| UI["Browser Management & 1-Click Setup"]
```

---

## Plugin Settings & Live Status

![Yjs Real-Time Sync plugin settings in Obsidian](./docs/images/plugin-ui-preview.jpg)

---

## Quick Start

### 1. Deploy Your Self-Hosted Server

Follow the 1-minute Docker or Linux installer guide in **[yjs-sync-server](https://github.com/jhwww36-arch/yjs-sync-server)**:

```bash
git clone https://github.com/jhwww36-arch/yjs-sync-server.git
cd yjs-sync-server
bash install.sh
```

Open your server's Web Management Console (`https://sync.example.com/`), set your admin password, and copy your **Server URL** and **Sync Token** (or click **Download plugin `data.json`**).

### 2. Install the Plugin in Obsidian

#### Option A: Community Plugins (once approved)
1. Open **Settings → Community plugins → Browse**.
2. Search for **Yjs Real-Time Sync**, click **Install**, and **Enable**.

#### Option B: Manual Install from GitHub Releases
1. Download `manifest.json`, `main.js`, and `styles.css` from the latest [GitHub Release](https://github.com/jhwww36-arch/yjs-realtime-sync/releases/latest).
2. Place all three files into `<YourVault>/.obsidian/plugins/yjs-realtime-sync/`.
3. Restart Obsidian and enable **Yjs Real-Time Sync**.

#### Option C: Build from Source
```bash
git clone https://github.com/jhwww36-arch/yjs-realtime-sync.git
cd yjs-realtime-sync
npm ci
npm run build
```

### 3. Configure & Sync

1. Open **Settings → Yjs Real-Time Sync**.
2. Enter your **Server URL** (e.g., `https://sync.example.com`), **Sync token**, and a unique **Device name** (e.g., `macbook`, `win-pc`, `android`).
3. Toggle **Enable real-time sync** on and click **Reconnect and sync**.
4. Check the cloud icon in the ribbon (desktop & mobile) or the status bar dot (desktop) for live sync state.

---

## Security & Trust Model

- **Trusted Self-Hosted Server (Not End-to-End Encrypted)**: The companion server stores unencrypted Yjs document states in SQLite so it can maintain a readable plaintext Markdown mirror and support headless Yjs automation peers.
- Always deploy behind HTTPS/WSS (the companion server includes built-in Caddy auto-HTTPS and free `sslip.io` support).
- Authentication tokens are transmitted strictly in the first WebSocket protocol frame and HTTP `Authorization: Bearer` headers, never in URL query strings.

---

## License

[MIT](./LICENSE)
