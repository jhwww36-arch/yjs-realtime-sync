#!/usr/bin/env bash
set -euo pipefail

# One-Command Installer for yjs-sync-server (Docker Compose + optional Caddy Auto-HTTPS)
# Usage:
#   bash install.sh
#   bash install.sh --domain sync.example.com
#   bash install.sh --port 3200 --no-caddy

INSTALL_DIR="${INSTALL_DIR:-/opt/yjs-sync-server}"
DOMAIN=""
PORT="3200"
TOKEN=""
USE_CADDY="auto"
NON_INTERACTIVE="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --no-caddy) USE_CADDY="false"; shift ;;
    --caddy) USE_CADDY="true"; shift ;;
    --yes|-y) NON_INTERACTIVE="true"; shift ;;
    -h|--help)
      cat <<'EOF'
Yjs Sync Server — One-Click Installer

Options:
  --dir <path>       Install directory (default: /opt/yjs-sync-server)
  --domain <host>    Public domain for automatic HTTPS via Caddy (e.g. sync.example.com)
  --port <port>      Host port when not using built-in Caddy (default: 3200)
  --token <secret>   Custom SYNC_TOKEN (>=16 chars). Auto-generated if omitted.
  --no-caddy         Do not start built-in Caddy (use your own Nginx/Caddy/Cloudflare Tunnel)
  --yes, -y          Non-interactive mode
EOF
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

echo "============================================================"
echo "  Yjs Sync Server — One-Click Installer"
echo "============================================================"

if ! command -v docker >/dev/null 2>&1; then
  echo "[1/4] Docker not found. Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker || true
  fi
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: Docker Compose v2 ('docker compose') is required." >&2
  exit 1
fi

if [[ "$NON_INTERACTIVE" != "true" && -t 0 ]]; then
  if [[ -z "$DOMAIN" ]]; then
    DETECTED_IP="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || true)"
    FREE_HINT=""
    if [[ "$DETECTED_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      FREE_SUB="${DETECTED_IP//./-}.sslip.io"
      FREE_HINT=" (or type 'free' to use ${FREE_SUB} with automatic HTTPS)"
    fi
    read -r -p "Domain for HTTPS${FREE_HINT}, or leave blank for HTTP port ${PORT}: " DOMAIN || true
    if [[ "${DOMAIN,,}" == "free" && -n "${FREE_SUB:-}" ]]; then
      DOMAIN="$FREE_SUB"
    fi
  fi
  if [[ -n "$DOMAIN" && "$USE_CADDY" == "auto" ]]; then
    read -r -p "Enable built-in Caddy Auto-HTTPS on ports 80/443? [Y/n]: " ans || true
    if [[ "${ans,,}" == "n" || "${ans,,}" == "no" ]]; then
      USE_CADDY="false"
    else
      USE_CADDY="true"
    fi
  fi
fi

if [[ "$USE_CADDY" == "auto" ]]; then
  if [[ -n "$DOMAIN" ]]; then
    USE_CADDY="true"
  else
    USE_CADDY="false"
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ ! -f "${SCRIPT_DIR}/Dockerfile" ]]; then
  echo "ERROR: Run install.sh from inside the server/ directory." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
if [[ "$(realpath "$SCRIPT_DIR")" != "$(realpath "$INSTALL_DIR")" ]]; then
  echo "[2/4] Copying server files to ${INSTALL_DIR}..."
  cp -R "${SCRIPT_DIR}/src" "${SCRIPT_DIR}/scripts" "${SCRIPT_DIR}/Dockerfile" "${SCRIPT_DIR}/.dockerignore" "${SCRIPT_DIR}/package.json" "${SCRIPT_DIR}/package-lock.json" "${INSTALL_DIR}/"
  cp "${SCRIPT_DIR}/docker-compose.example.yml" "${INSTALL_DIR}/docker-compose.yml"
  cp "${SCRIPT_DIR}/Caddyfile.example" "${INSTALL_DIR}/Caddyfile"
else
  echo "[2/4] Using current directory ${INSTALL_DIR}..."
  [[ -f "${INSTALL_DIR}/docker-compose.yml" ]] || cp "${INSTALL_DIR}/docker-compose.example.yml" "${INSTALL_DIR}/docker-compose.yml"
  [[ -f "${INSTALL_DIR}/Caddyfile" ]] || cp "${INSTALL_DIR}/Caddyfile.example" "${INSTALL_DIR}/Caddyfile"
fi

cd "$INSTALL_DIR"

if [[ -z "$TOKEN" ]]; then
  if [[ -f .env ]] && grep -q '^SYNC_TOKEN=.\{16,\}' .env; then
    TOKEN="$(grep '^SYNC_TOKEN=' .env | head -n 1 | cut -d'=' -f2-)"
    echo "[3/4] Reusing existing SYNC_TOKEN from ${INSTALL_DIR}/.env"
  else
    if command -v openssl >/dev/null 2>&1; then
      TOKEN="$(openssl rand -hex 32)"
    else
      TOKEN="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
    fi
    echo "[3/4] Generated strong 64-char random SYNC_TOKEN"
  fi
fi

PUBLIC_URL=""
if [[ -n "$DOMAIN" ]]; then
  PUBLIC_URL="https://${DOMAIN#https://}"
  PUBLIC_URL="${PUBLIC_URL#http://}"
  PUBLIC_URL="https://${PUBLIC_URL#https://}"
fi

BIND_HOST="0.0.0.0"
if [[ "$USE_CADDY" == "true" ]]; then
  BIND_HOST="127.0.0.1"
fi

cat > .env <<EOF
SYNC_TOKEN=${TOKEN}
SYNC_DOMAIN=${DOMAIN:-localhost}
PUBLIC_URL=${PUBLIC_URL}
SYNC_BIND=${BIND_HOST}:${PORT}
EXPORT_INTERVAL_MINUTES=15
EXPORT_INCLUDE_BLOBS=false
GIT_BACKUP_ENABLED=false
GIT_REMOTE=
GIT_BRANCH=main
MAX_BLOB_MB=50
MAX_TOTAL_BLOB_GB=15
EOF
chmod 600 .env

echo "[4/4] Building and starting containers..."
if [[ "$USE_CADDY" == "true" ]]; then
  docker compose --profile https up -d --build
else
  docker compose up -d --build
fi

echo "Waiting for server health check..."
for _ in $(seq 1 20); do
  if docker exec yjs-sync-server wget -qO- http://127.0.0.1:3200/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

CONSOLE_URL="${PUBLIC_URL:-http://<your-server-ip>:${PORT}}"
echo ""
echo "============================================================"
echo "  Installation Complete!"
echo "============================================================"
echo "  Web Admin Console : ${CONSOLE_URL}/"
echo "  Sync Access Token : ${TOKEN}"
echo ""
echo "  Next Steps:"
echo "  1. Open ${CONSOLE_URL}/ in your browser."
echo "  2. Run 'docker logs yjs-sync-server' to copy your one-time Setup Code (or paste the Sync Token above) and set your Admin Password."
echo "  3. Sign in from any device with your Admin Password to configure Domain/HTTPS, copy your Sync Token, or download Obsidian data.json."
echo "============================================================"
