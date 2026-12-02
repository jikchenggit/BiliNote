#!/usr/bin/env bash
# =============================================================================
# BiliNote Linux One-Command Source Deployment Script (Ubuntu / Debian)
#
# Installs/verifies prerequisites, syncs Python 3.11 venv via uv (auto GPU),
# builds the React frontend, installs systemd service + Nginx reverse proxy,
# and verifies backend health.
#
# Usage:
#   sudo bash scripts/deploy-linux.sh [OPTIONS]
#
# Options:
#   --dir <path>         Repository directory (default: /home/bilinote/BiliNote)
#   --user <name>        Linux service user (default: bilinote)
#   --port <port>        Nginx listen port (default: 80)
#   --gpu <auto|on|off>  CUDA GPU mode for Faster-Whisper (default: auto)
#   --auto-install       Auto-install missing prerequisites via apt/curl
#   --skip-frontend      Skip pnpm install & frontend build
#   --skip-nginx         Skip Nginx configuration & reload
#   -h, --help           Show this help message
# =============================================================================

set -euo pipefail

# Defaults
APP_DIR="/home/bilinote/BiliNote"
APP_USER="bilinote"
APP_PORT="80"
GPU_MODE="auto"
AUTO_INSTALL=0
SKIP_FRONTEND=0
SKIP_NGINX=0
WEB_ROOT="/var/www/bilinote"
SERVICE_NAME="bilinote-backend"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
NGINX_CONF="/etc/nginx/conf.d/bilinote.conf"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

# Parse CLI arguments
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      APP_DIR="${2:?--dir requires a path}"
      shift 2
      ;;
    --user)
      APP_USER="${2:?--user requires a username}"
      shift 2
      ;;
    --port)
      APP_PORT="${2:?--port requires a port number}"
      shift 2
      ;;
    --gpu)
      GPU_MODE="${2:?--gpu requires auto|on|off}"
      shift 2
      ;;
    --auto-install)
      AUTO_INSTALL=1
      shift
      ;;
    --skip-frontend)
      SKIP_FRONTEND=1
      shift
      ;;
    --skip-nginx)
      SKIP_NGINX=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      usage
      exit 1
      ;;
  esac
done

if [[ "$EUID" -ne 0 ]]; then
  log_error "Please run this script with sudo or as root."
  exit 1
fi

if [[ ! "$GPU_MODE" =~ ^(auto|on|off)$ ]]; then
  log_error "--gpu must be one of: auto, on, off (got: $GPU_MODE)"
  exit 1
fi

if [[ ! -d "${APP_DIR}/backend" ]]; then
  SCRIPT_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  if [[ -d "${SCRIPT_REPO_DIR}/backend" && "$APP_DIR" == "/home/bilinote/BiliNote" ]]; then
    log_warn "${APP_DIR}/backend not found; falling back to current repo: ${SCRIPT_REPO_DIR}"
    APP_DIR="${SCRIPT_REPO_DIR}"
  else
    log_error "Backend directory not found at ${APP_DIR}/backend. Pass --dir <repo_path>."
    exit 1
  fi
fi

# Helper: run command as target service user with standard PATH
run_as_user() {
  local user_home
  user_home="$(getent passwd "$APP_USER" | cut -d: -f6)"
  su -s /bin/bash "$APP_USER" -c "export PATH=\"${user_home}/.local/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\"; $*"
}

# -----------------------------------------------------------------------------
# 1. Ensure service user exists
# -----------------------------------------------------------------------------
log_info "Step 1/7: Checking service user '${APP_USER}'..."
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd -r -m -s /bin/bash "$APP_USER"
  log_ok "Created user '${APP_USER}'."
else
  log_ok "User '${APP_USER}' already exists."
fi
APP_GROUP="$(id -gn "$APP_USER")"
USER_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"

# -----------------------------------------------------------------------------
# 2. Check / install system prerequisites
# -----------------------------------------------------------------------------
log_info "Step 2/7: Checking prerequisites (ffmpeg, uv, node >= 20, pnpm 9.x, nginx)..."

MISSING_TOOLS=()

check_apt_tool() {
  local cmd="$1"
  local pkg="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    if [[ "$AUTO_INSTALL" -eq 1 ]]; then
      log_info "Installing ${pkg} via apt..."
      apt-get update -qq
      apt-get install -y -qq "$pkg"
    else
      MISSING_TOOLS+=("${cmd} (install: sudo apt-get update && sudo apt-get install -y ${pkg})")
    fi
  fi
}

check_apt_tool "ffmpeg" "ffmpeg"
if [[ "$SKIP_NGINX" -eq 0 ]]; then
  check_apt_tool "nginx" "nginx"
fi

# Check uv (either globally or in APP_USER's ~/.local/bin)
UV_BIN=""
if command -v uv >/dev/null 2>&1; then
  UV_BIN="$(command -v uv)"
elif [[ -x "${USER_HOME}/.local/bin/uv" ]]; then
  UV_BIN="${USER_HOME}/.local/bin/uv"
elif [[ -x "/root/.local/bin/uv" ]]; then
  UV_BIN="/root/.local/bin/uv"
fi

if [[ -z "$UV_BIN" ]]; then
  if [[ "$AUTO_INSTALL" -eq 1 ]]; then
    log_info "Installing uv for user '${APP_USER}'..."
    run_as_user "curl -LsSf https://astral.sh/uv/install.sh | sh"
    UV_BIN="${USER_HOME}/.local/bin/uv"
  else
    MISSING_TOOLS+=("uv (install: curl -LsSf https://astral.sh/uv/install.sh | sh)")
  fi
fi

# Check Node.js >= 20 & pnpm 9.x (only when building frontend)
if [[ "$SKIP_FRONTEND" -eq 0 ]]; then
  NODE_OK=0
  if command -v node >/dev/null 2>&1; then
    NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
    if [[ "$NODE_MAJOR" -ge 20 ]]; then
      NODE_OK=1
    fi
  fi

  if [[ "$NODE_OK" -eq 0 ]]; then
    if [[ "$AUTO_INSTALL" -eq 1 ]]; then
      log_info "Installing Node.js 20.x via NodeSource..."
      apt-get update -qq
      apt-get install -y -qq ca-certificates curl gnupg
      curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
      apt-get install -y -qq nodejs
    else
      MISSING_TOOLS+=("node >= 20 (install: curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs)")
    fi
  fi

  PNPM_OK=0
  if command -v pnpm >/dev/null 2>&1; then
    PNPM_MAJOR="$(pnpm -v | cut -d. -f1)"
    if [[ "$PNPM_MAJOR" -eq 9 ]]; then
      PNPM_OK=1
    else
      log_warn "Detected pnpm $(pnpm -v). Recommended version is 9.x (pnpm 11+ is incompatible with Node 20)."
      PNPM_OK=1
    fi
  fi

  if [[ "$PNPM_OK" -eq 0 ]]; then
    if [[ "$AUTO_INSTALL" -eq 1 ]]; then
      log_info "Installing pnpm@9.15.0 globally via npm..."
      npm install -g pnpm@9.15.0
    else
      MISSING_TOOLS+=("pnpm 9.x (install: sudo npm install -g pnpm@9.15.0)")
    fi
  fi
fi

if [[ "${#MISSING_TOOLS[@]}" -gt 0 ]]; then
  log_error "Missing required prerequisites:"
  for item in "${MISSING_TOOLS[@]}"; do
    echo "  - ${item}" >&2
  done
  echo "" >&2
  log_info "Install them manually or re-run with --auto-install."
  exit 1
fi
log_ok "All prerequisites satisfied."

# -----------------------------------------------------------------------------
# 3. Prepare .env (strip inline comments safely for systemd EnvironmentFile)
# -----------------------------------------------------------------------------
log_info "Step 3/7: Preparing ${APP_DIR}/.env..."
if [[ ! -f "${APP_DIR}/.env" ]]; then
  if [[ -f "${APP_DIR}/.env.example" ]]; then
    # Remove trailing inline comments ("  # ...") while keeping full-line comments and URLs intact
    sed -E '/^[[:space:]]*#/! s/[[:space:]]+#.*$//' "${APP_DIR}/.env.example" > "${APP_DIR}/.env"
    log_ok "Created ${APP_DIR}/.env from .env.example (inline comments stripped)."
  else
    log_warn ".env.example not found; creating minimal .env"
    cat > "${APP_DIR}/.env" <<'EOF'
BACKEND_HOST=0.0.0.0
BACKEND_PORT=8483
ENV=production
TRANSCRIBER_TYPE=fast-whisper
WHISPER_MODEL_SIZE=tiny
HF_ENDPOINT=https://hf-mirror.com
EOF
  fi
else
  log_ok "Keeping existing ${APP_DIR}/.env."
fi

# Read BACKEND_PORT from .env (default 8483)
BACKEND_PORT="$(grep -E '^BACKEND_PORT=' "${APP_DIR}/.env" | tail -n 1 | cut -d= -f2 | sed -E 's/[[:space:]]+#.*$//' | tr -d '[:space:]' || true)"
BACKEND_PORT="${BACKEND_PORT:-8483}"

# Ensure ownership before running uv/pnpm as APP_USER
chown -R "${APP_USER}:${APP_GROUP}" "${APP_DIR}"

# -----------------------------------------------------------------------------
# 4. Sync backend Python 3.11 environment via uv (with auto GPU detection)
# -----------------------------------------------------------------------------
log_info "Step 4/7: Syncing backend Python 3.11 environment..."
USE_GPU=0
if [[ "$GPU_MODE" == "on" ]]; then
  USE_GPU=1
elif [[ "$GPU_MODE" == "auto" ]]; then
  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
    USE_GPU=1
    log_ok "NVIDIA GPU detected via nvidia-smi; enabling --extra gpu."
  else
    log_info "No NVIDIA GPU detected; installing CPU dependencies."
  fi
fi

UV_SYNC_ARGS="--python 3.11"
if [[ "$USE_GPU" -eq 1 ]]; then
  UV_SYNC_ARGS="${UV_SYNC_ARGS} --extra gpu"
fi

run_as_user "cd '${APP_DIR}/backend' && '${UV_BIN}' sync ${UV_SYNC_ARGS}"
log_ok "Backend virtualenv ready at ${APP_DIR}/backend/.venv."

# Discover CUDA/cuDNN library paths inside venv if GPU is enabled
LD_LIB_PATH=""
if [[ "$USE_GPU" -eq 1 ]]; then
  LD_LIB_PATH="$(run_as_user "'${APP_DIR}/backend/.venv/bin/python' - <<'PYEOF'
import os
paths = []
for mod_name in ('nvidia.cublas.lib', 'nvidia.cudnn.lib'):
    try:
        mod = __import__(mod_name, fromlist=['__file__'])
        p = os.path.dirname(mod.__file__)
        if os.path.isdir(p):
            paths.append(p)
    except Exception:
        pass
print(':'.join(paths))
PYEOF
" || true)"
  if [[ -n "$LD_LIB_PATH" ]]; then
    log_ok "Detected CUDA runtime libraries: ${LD_LIB_PATH}"
  else
    log_warn "GPU mode enabled, but nvidia.cublas/cudnn libs were not found in venv."
  fi
fi

# -----------------------------------------------------------------------------
# 5. Build frontend and sync to /var/www/bilinote
# -----------------------------------------------------------------------------
if [[ "$SKIP_FRONTEND" -eq 0 ]]; then
  log_info "Step 5/7: Building frontend and syncing to ${WEB_ROOT}..."
  run_as_user "cd '${APP_DIR}/BillNote_frontend' && pnpm install --frozen-lockfile && DOCKER_BUILD=1 pnpm build"
  mkdir -p "${WEB_ROOT}"
  rm -rf "${WEB_ROOT:?}/"*
  cp -r "${APP_DIR}/BillNote_frontend/dist/." "${WEB_ROOT}/"
  chown -R www-data:www-data "${WEB_ROOT}" 2>/dev/null || true
  log_ok "Frontend synced to ${WEB_ROOT}."
else
  log_info "Step 5/7: Skipping frontend build (--skip-frontend)."
fi

# -----------------------------------------------------------------------------
# 6. Install & start systemd service + configure Nginx
# -----------------------------------------------------------------------------
log_info "Step 6/7: Installing systemd unit ${SERVICE_FILE}..."
TEMPLATE_FILE="${APP_DIR}/scripts/bilinote-backend.service.template"
if [[ ! -f "$TEMPLATE_FILE" ]]; then
  log_error "Service template not found: ${TEMPLATE_FILE}"
  exit 1
fi

sed \
  -e "s|__USER__|${APP_USER}|g" \
  -e "s|__GROUP__|${APP_GROUP}|g" \
  -e "s|__APP_DIR__|${APP_DIR}|g" \
  -e "s|__LD_LIBRARY_PATH__|${LD_LIB_PATH}|g" \
  "$TEMPLATE_FILE" > "${SERVICE_FILE}"

# Remove LD_LIBRARY_PATH line if empty so systemd does not export an empty value
if [[ -z "$LD_LIB_PATH" ]]; then
  sed -i '/^Environment=LD_LIBRARY_PATH=$/d' "${SERVICE_FILE}"
fi

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"
log_ok "systemd service '${SERVICE_NAME}' enabled and started."

if [[ "$SKIP_NGINX" -eq 0 ]]; then
  log_info "Configuring Nginx at ${NGINX_CONF} (port ${APP_PORT})..."
  cat > "${NGINX_CONF}" <<EOF
server {
  listen ${APP_PORT};
  client_max_body_size 10G;

  gzip on;
  gzip_vary on;
  gzip_min_length 1024;
  gzip_proxied any;
  gzip_types text/plain text/css application/json application/javascript text/xml application/xml application/xml+rss text/javascript image/svg+xml;

  location / {
    root ${WEB_ROOT};
    index index.html;
    try_files \$uri \$uri/ /index.html;
  }

  # Fast PDF / raw courseware streaming (disable proxy buffering for instant 206 Range rendering)
  location /api/ext/wiki/raw/ {
    proxy_pass http://127.0.0.1:${BACKEND_PORT};
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
  }

  location /api/ {
    proxy_pass http://127.0.0.1:${BACKEND_PORT};
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
  }

  location /static/ {
    proxy_pass http://127.0.0.1:${BACKEND_PORT}/static/;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    expires 7d;
    add_header Cache-Control "public, immutable";
  }

  # Same-origin local video playback with HTTP Range streaming (no proxy buffering)
  location /uploads/ {
    proxy_pass http://127.0.0.1:${BACKEND_PORT}/uploads/;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 600s;
  }
}
EOF

  if [[ "$APP_PORT" == "80" && -L /etc/nginx/sites-enabled/default ]]; then
    log_warn "Disabling /etc/nginx/sites-enabled/default to avoid port 80 conflict."
    rm -f /etc/nginx/sites-enabled/default
  fi

  nginx -t
  systemctl enable nginx
  systemctl reload nginx || systemctl restart nginx
  log_ok "Nginx configured and reloaded."
else
  log_info "Skipping Nginx configuration (--skip-nginx)."
fi

# -----------------------------------------------------------------------------
# 7. Health Check
# -----------------------------------------------------------------------------
log_info "Step 7/7: Waiting for backend health check (http://127.0.0.1:${BACKEND_PORT}/api/sys_health)..."
HEALTHY=0
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${BACKEND_PORT}/api/sys_health" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done

if [[ "$HEALTHY" -eq 1 ]]; then
  log_ok "BiliNote backend is healthy!"
else
  log_error "Backend health check failed after 20s. Inspect logs with:"
  echo "  journalctl -u ${SERVICE_NAME} -n 100 --no-pager" >&2
  exit 1
fi

echo ""
echo "============================================================================="
echo -e "${GREEN}BiliNote deployment complete!${NC}"
echo "  Web URL:         http://<server-ip>:${APP_PORT}"
echo "  Backend API:     http://127.0.0.1:${BACKEND_PORT}"
echo "  Admin account:   admin@bilinote.local (random initial password printed in backend logs; or set ADMIN_PASSWORD before first start)"
echo "  Manage service:  sudo bash ${APP_DIR}/scripts/bilinote-ctl.sh status"
echo "============================================================================="
