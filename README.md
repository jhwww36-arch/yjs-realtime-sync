# Yjs Real-Time Sync

Self-hosted, single-owner **Yjs CRDT real-time sync** for Obsidian across **macOS, Windows, and Android** — including both the **Obsidian plugin** (repo root, packaged cleanly in GitHub Releases) and the lightweight **self-hosted sync server** (`server/`) with a built-in **Web Management Console** and one-command Docker deployment.

![Yjs Real-Time Sync cross-device architecture](./docs/images/hero-sync-flow.jpg)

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
- **Tiny VPS friendly server (`server/`)**: Runs smoothly on a 1 GB RAM VPS (`mem_limit: 350m`, Node 22 native `node:sqlite` WAL with zero C++ build dependencies), with automatic plaintext Markdown mirror & Git backup.

---

## How It Works

```mermaid
flowchart LR
  Mac[macOS Obsidian] <-->|WSS CRDT and HTTPS Blobs| Srv[yjs-sync-server]
  Win[Windows Obsidian] <-->|WSS CRDT and HTTPS Blobs| Srv
  And[Android Obsidian] <-->|WSS CRDT and HTTPS Blobs| Srv
  Srv -->|One-Way Export| Git[Plaintext Markdown / Git Backup]
  Srv -->|Built-in Web Console| UI[Browser Management UI]
```

### Repository Structure

- **Repository root (`manifest.json`, `versions.json`, `src/`, `styles.css`)**: The Obsidian plugin itself. GitHub Releases contain **only** `manifest.json`, `main.js`, and `styles.css` in accordance with Obsidian Community Plugin guidelines.
- **`server/`**: The optional self-hosted backend (`Dockerfile`, `docker-compose.example.yml`, `Caddyfile.example`, `install.sh`, and Web Management Console).

---

## Plugin Settings & Web Management Console

### Obsidian Plugin Settings

![Yjs Real-Time Sync plugin settings in Obsidian](./docs/images/plugin-ui-preview.jpg)

### Built-In Web Management Console (`/`)

Configure domain, HTTPS DNS guidance, Sync Tokens, storage quotas, and Git backup directly in your browser — **zero code editing, zero container restarts**:

![Web Management Console](./docs/images/web-console-preview.jpg)

- **Password-only Admin Login (separate from Sync Tokens)**: Sign in on any new phone or laptop with your own password to copy your 64-character Sync Token or download Obsidian's `data.json` in one click.
- **Guided Domain & Mobile HTTPS Setup (3 Paths)**:
  - **Cloudflare Domain**: Auto-detected Server IPv4 + copyable Host record + direct link to Cloudflare DNS.
  - **Other DNS Providers**: Pre-filled `A` record table + live **Check DNS Now** button.
  - **Free Subdomain (Zero Cost)**: One-click `sslip.io` subdomain (`<ip>.sslip.io`) for free automatic Let's Encrypt HTTPS via Caddy.
- **Zero-downtime Token Rotation**: Add new tokens and revoke old ones without locking yourself out.
- **One-Click Deploy SSH Key**: Generate an Ed25519 key inside the console and copy the public key directly into GitHub Deploy Keys.

---

## Quick Start

### 1. Deploy Your Self-Hosted Server (`server/`)

#### Option A: One-Command Linux Installer (Recommended)

```bash
git clone https://github.com/jhwww36-arch/yjs-realtime-sync.git
cd yjs-realtime-sync/server
bash install.sh
```

- Automatically checks/installs Docker, generates a 64-character `SYNC_TOKEN`, configures `.env` & `docker-compose.yml`, and starts the server.
- Supports your own domain (`bash install.sh --domain sync.example.com --yes`) or typing `free` during interactive setup to auto-enable free `<ip>.sslip.io` HTTPS via Caddy.

#### Option B: Docker Compose (Zero-Config First-Run Web Setup)

```bash
git clone https://github.com/jhwww36-arch/yjs-realtime-sync.git
cd yjs-realtime-sync/server
cp docker-compose.example.yml docker-compose.yml
cp Caddyfile.example Caddyfile

# HTTP mode (or behind your own Nginx / Caddy / Cloudflare Tunnel):
docker compose up -d --build

# Or built-in automatic HTTPS mode (requires DNS A record pointing to your server):
SYNC_DOMAIN=sync.example.com docker compose --profile https up -d --build
```

When started without `SYNC_TOKEN`, all sync endpoints remain locked (`401 Unauthorized`). View your one-time Setup Code in logs:

```bash
docker logs yjs-sync-server
```

Open `http://<your-server-ip>:3200/` (or `https://sync.example.com/`), enter the Setup Code to set your **Admin Password**, and copy your **Server URL** and **Sync Token** (or click **Download plugin `data.json`**).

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

## Server Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3200` | Internal HTTP / WebSocket listen port |
| `DATA_DIR` | `/app/data` | Persistent volume for SQLite DB, blobs, mirror, keys, and `settings.json` |
| `SYNC_TOKEN` | _(empty)_ | Primary Obsidian Sync Token (`>= 16` chars). Empty triggers locked first-run setup |
| `SYNC_TOKENS` | _(empty)_ | Optional comma/space-separated tokens for rotation |
| `PUBLIC_URL` | _(empty)_ | Public base URL (e.g. `https://sync.example.com`) |
| `SETUP_CODE` | _(auto)_ | Optional fixed one-time setup code (`>= 8` chars) for automated provisioning |
| `EXPORT_INTERVAL_MINUTES` | `15` | Periodic mirror/Git backup interval in minutes (`0` disables scheduled runs) |
| `EXPORT_INCLUDE_BLOBS` | `false` | If `true`, copies binary attachments into `data/mirror/` alongside Markdown |
| `GIT_BACKUP_ENABLED` | `false` | Enable automatic Git commit & push from `data/mirror/` |
| `GIT_REMOTE` | _(empty)_ | SSH Git remote URL (`git@github.com:user/vault-backup.git`) |
| `GIT_BRANCH` | `main` | Target Git branch |
| `GIT_SSH_KEY_PATH` | _(empty)_ | Path to SSH private key inside the container |
| `MAX_BLOB_MB` | `50` | Maximum size per single binary attachment in MB |
| `MAX_TOTAL_BLOB_GB` | `15` | Total storage quota for attachments + pending chunks in GB |

---

## Offline Disaster Recovery

Always stop the server container before rebuilding SQLite from plaintext Markdown:

```bash
docker compose stop yjs-sync-server
docker compose run --rm yjs-sync-server \
  node scripts/rebuild-from-markdown.mjs /app/data/mirror /app/data --force
docker compose start yjs-sync-server
```

---

## Security & Trust Model

- **Trusted Self-Hosted Server (Not End-to-End Encrypted)**: The server stores unencrypted Yjs document states in SQLite so it can maintain a readable plaintext Markdown mirror and support headless Yjs automation peers.
- Always deploy behind HTTPS/WSS (the `server/` bundle includes built-in Caddy auto-HTTPS and free `sslip.io` support).
- Authentication tokens are transmitted strictly in the first WebSocket protocol frame and HTTP `Authorization: Bearer` headers, never in URL query strings.

---

## License

[MIT](./LICENSE)
