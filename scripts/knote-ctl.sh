#!/usr/bin/env bash
# =============================================================================
# BiliNote Linux Service Control Wrapper (systemd + Nginx)
#
# Usage:
#   sudo bash scripts/bilinote-ctl.sh <command> [args]
#
# Commands:
#   start       Start backend service (and nginx if installed)
#   stop        Stop backend service
#   restart     Restart backend service and reload nginx
#   status      Show systemd & nginx status
#   logs        Show backend logs (passes extra flags to journalctl, e.g. -f, -n 100)
#   update      git pull, uv sync, rebuild frontend, sync /var/www/bilinote, restart & verify
#   health      Check systemd state, nginx config, /api/sys_health, and GPU status
#   uninstall   Stop/disable service and remove systemd unit + nginx conf (keeps repo & data)
# =============================================================================

set -euo pipefail

SERVICE_NAME="bilinote-backend"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
NGINX_CONF="/etc/nginx/conf.d/bilinote.conf"
WEB_ROOT="/var/www/bilinote"

# Resolve repo directory (prefer systemd WorkingDirectory parent, fallback to script location)
SCRIPT_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${SCRIPT_REPO_DIR}"
APP_USER="bilinote"

if [[ -f "${SERVICE_FILE}" ]]; then
  UNIT_WORKDIR="$(grep -E '^WorkingDirectory=' "${SERVICE_FILE}" | head -n 1 | cut -d= -f2 || true)"
  if [[ -n "${UNIT_WORKDIR}" ]]; then
    APP_DIR="$(dirname "${UNIT_WORKDIR}")"
  fi
  UNIT_USER="$(grep -E '^User=' "${SERVICE_FILE}" | head -n 1 | cut -d= -f2 || true)"
  if [[ -n "${UNIT_USER}" ]]; then
    APP_USER="${UNIT_USER}"
  fi
fi

BACKEND_PORT="8483"
if [[ -f "${APP_DIR}/.env" ]]; then
  PARSED_PORT="$(grep -E '^BACKEND_PORT=' "${APP_DIR}/.env" | tail -n 1 | cut -d= -f2 | sed -E 's/[[:space:]]+#.*$//' | tr -d '[:space:]' || true)"
  BACKEND_PORT="${PARSED_PORT:-8483}"
fi

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

log_info()  { echo -e "${BLUE}[INFO]${NC} $*"; }
log_ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

require_root() {
  if [[ "$EUID" -ne 0 ]]; then
    log_error "This command requires root privileges. Please run with sudo."
    exit 1
  fi
}

run_as_user() {
  local user_home
  user_home="$(getent passwd "$APP_USER" | cut -d: -f6)"
  su -s /bin/bash "$APP_USER" -c "export PATH=\"${user_home}/.local/bin:/usr/local/bin:/usr/bin:/bin:\$PATH\"; $*"
}

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

cmd_start() {
  require_root
  systemctl start "${SERVICE_NAME}"
  if systemctl list-unit-files nginx.service >/dev/null 2>&1; then
    systemctl start nginx || true
  fi
  log_ok "Started ${SERVICE_NAME}."
}

cmd_stop() {
  require_root
  systemctl stop "${SERVICE_NAME}"
  log_ok "Stopped ${SERVICE_NAME}."
}

cmd_restart() {
  require_root
  systemctl restart "${SERVICE_NAME}"
  if [[ -f "${NGINX_CONF}" ]] && command -v nginx >/dev/null 2>&1; then
    nginx -t && systemctl reload nginx
  fi
  log_ok "Restarted ${SERVICE_NAME}."
}

cmd_status() {
  systemctl status "${SERVICE_NAME}" --no-pager || true
  echo ""
  if command -v nginx >/dev/null 2>&1; then
    echo "--- nginx ---"
    systemctl is-active nginx || true
  fi
}

cmd_logs() {
  if [[ $# -eq 0 ]]; then
    journalctl -u "${SERVICE_NAME}" -n 100 -f
  else
    journalctl -u "${SERVICE_NAME}" "$@"
  fi
}

cmd_health() {
  local ok=1

  if systemctl is-active --quiet "${SERVICE_NAME}"; then
    log_ok "systemd ${SERVICE_NAME}: active"
  else
    log_error "systemd ${SERVICE_NAME}: NOT active"
    ok=0
  fi

  local health_json
  if health_json="$(curl -fsS --max-time 5 "http://127.0.0.1:${BACKEND_PORT}/api/sys_health" 2>/dev/null)"; then
    log_ok "Backend HTTP (127.0.0.1:${BACKEND_PORT}/api/sys_health): ${health_json}"
  else
    log_error "Backend HTTP health check failed on port ${BACKEND_PORT}"
    ok=0
  fi

  if command -v nginx >/dev/null 2>&1; then
    if systemctl is-active --quiet nginx; then
      log_ok "nginx: active"
    else
      log_warn "nginx: NOT active"
    fi
  fi

  if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
    local gpu_name
    gpu_name="$(nvidia-smi --query-gpu=name --format=csv,noheader | head -n 1)"
    log_info "NVIDIA GPU detected: ${gpu_name}"
  fi

  if [[ "$ok" -eq 0 ]]; then
    exit 1
  fi
}

cmd_update() {
  require_root
  log_info "Updating BiliNote in ${APP_DIR} (user: ${APP_USER})..."

  run_as_user "cd '${APP_DIR}' && git pull --ff-only"

  local uv_sync_args="--python 3.11"
  if [[ -f "${SERVICE_FILE}" ]] && grep -q '^Environment=LD_LIBRARY_PATH=' "${SERVICE_FILE}"; then
    uv_sync_args="${uv_sync_args} --extra gpu"
  elif command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
    uv_sync_args="${uv_sync_args} --extra gpu"
  fi

  log_info "Syncing backend dependencies (uv sync ${uv_sync_args})..."
  run_as_user "cd '${APP_DIR}/backend' && uv sync ${uv_sync_args}"

  if command -v pnpm >/dev/null 2>&1 && [[ -d "${APP_DIR}/BillNote_frontend" ]]; then
    log_info "Rebuilding frontend..."
    run_as_user "cd '${APP_DIR}/BillNote_frontend' && pnpm install --frozen-lockfile && DOCKER_BUILD=1 pnpm build"
    mkdir -p "${WEB_ROOT}"
    rm -rf "${WEB_ROOT:?}/"*
    cp -r "${APP_DIR}/BillNote_frontend/dist/." "${WEB_ROOT}/"
    chown -R www-data:www-data "${WEB_ROOT}" 2>/dev/null || true
    log_ok "Frontend updated at ${WEB_ROOT}."
  else
    log_warn "pnpm not found; skipping frontend rebuild."
  fi

  cmd_restart
  sleep 2
  cmd_health
  log_ok "Update complete!"
}

cmd_uninstall() {
  require_root
  log_warn "This will stop and remove:"
  echo "  - ${SERVICE_FILE}"
  echo "  - ${NGINX_CONF}"
  echo "  (Repository and data in ${APP_DIR} will NOT be deleted.)"
  read -r -p "Continue? [y/N] " confirm
  if [[ ! "${confirm}" =~ ^[Yy]$ ]]; then
    log_info "Cancelled."
    exit 0
  fi

  systemctl stop "${SERVICE_NAME}" 2>/dev/null || true
  systemctl disable "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "${SERVICE_FILE}"
  systemctl daemon-reload

  if [[ -f "${NGINX_CONF}" ]]; then
    rm -f "${NGINX_CONF}"
    if command -v nginx >/dev/null 2>&1; then
      nginx -t && systemctl reload nginx || true
    fi
  fi

  log_ok "Uninstalled systemd service and Nginx config. Data in ${APP_DIR} was preserved."
}

COMMAND="${1:-}"
shift || true

case "${COMMAND}" in
  start)     cmd_start ;;
  stop)      cmd_stop ;;
  restart)   cmd_restart ;;
  status)    cmd_status ;;
  logs)      cmd_logs "$@" ;;
  update)    cmd_update ;;
  health)    cmd_health ;;
  uninstall) cmd_uninstall ;;
  -h|--help|"")
    usage
    exit 0
    ;;
  *)
    log_error "Unknown command: ${COMMAND}"
    usage
    exit 1
    ;;
esac
