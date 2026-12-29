#!/usr/bin/env bash
set -euo pipefail

# Hardened Arch Linux launcher for Mei-Bot
# Layer 1: bubblewrap (bwrap) isolates filesystem so Mei-Bot CANNOT see $HOME or personal files
# Layer 2: Node.js --permission confines fs access strictly to /app (ro) and /app/runtime (rw)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

mkdir -p "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"
chmod 700 "${PROJECT_DIR}/runtime" "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"

BRIDGE_PID=""
cleanup_bridge() {
  if [[ -n "${BRIDGE_PID}" ]] && kill -0 "${BRIDGE_PID}" 2>/dev/null; then
    kill "${BRIDGE_PID}" 2>/dev/null || true
    wait "${BRIDGE_PID}" 2>/dev/null || true
  fi
}
trap cleanup_bridge EXIT INT TERM

# Safe whitelist reader for .env (no source/eval; never loads raw Google cookies into Node)
load_allowed_env_vars() {
  local env_file="$1"
  [[ -f "${env_file}" ]] || return 0
  while IFS= read -r raw_line || [[ -n "${raw_line}" ]]; do
    local line="${raw_line%$'\r'}"
    [[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
    if [[ "${line}" =~ ^[[:space:]]*([A-Z0-9_]+)[[:space:]]*=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      # Trim surrounding whitespace and matching quotes
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ "${#val}" -ge 2 ]]; then
        if [[ "${val:0:1}" == '"' && "${val: -1}" == '"' ]] || [[ "${val:0:1}" == "'" && "${val: -1}" == "'" ]]; then
          val="${val:1:${#val}-2}"
        fi
      fi
      case "${key}" in
        MEI_AI_PROVIDER|DEEPSEEK_API_KEY|MEI_DEEPSEEK_MODEL|MEI_DEEPSEEK_BASE_URL|MEI_LOG_LEVEL|MEI_MAX_VIDEO_MB|MEI_MAX_CONCURRENCY|MEI_ADMIN_NUMBERS)
          if [[ -z "${!key:-}" && -n "${val}" ]]; then
            export "${key}=${val}"
          fi
          ;;
      esac
    fi
  done < "${env_file}"
}

load_allowed_env_vars "${PROJECT_DIR}/.env"
AI_PROVIDER="${MEI_AI_PROVIDER:-gemini-web}"

# Auto-start zero-dependency Python Gemini Web bridge ONLY when provider uses Gemini Web
GEMINI_WEB_PY="$(command -v python3 || true)"
GEMINI_WEB_PORT="${MEI_GEMINI_WEB_PORT:-8085}"
if [[ "${AI_PROVIDER}" == "gemini-web" || "${AI_PROVIDER}" == "auto" ]]; then
  if [[ -f "${PROJECT_DIR}/.env" ]] && grep -qE '^GEMINI_COOKIE_1PSID=' "${PROJECT_DIR}/.env"; then
    if [[ -n "${GEMINI_WEB_PY}" ]]; then
      # Pick a free local loopback port so a leftover bridge process never causes HTTP 403 token mismatch
      GEMINI_WEB_PORT="$("${GEMINI_WEB_PY}" -c "import socket; base=int('${GEMINI_WEB_PORT}'); p=base
for cand in range(base, base+20):
    s=socket.socket();
    try:
        s.bind(('127.0.0.1', cand)); p=cand; break
    except OSError: pass
    finally: s.close()
print(p)")"
      export MEI_GEMINI_WEB_PORT="${GEMINI_WEB_PORT}"
      export MEI_GEMINI_WEB_URL="http://127.0.0.1:${GEMINI_WEB_PORT}"
      export MEI_GEMINI_WEB_TOKEN="$("${GEMINI_WEB_PY}" -c 'import secrets; print(secrets.token_hex(16))')"

      echo "🐍 Iniciando puente local Gemini Web en ${MEI_GEMINI_WEB_URL}..."
      "${GEMINI_WEB_PY}" "${PROJECT_DIR}/scripts/gemini_web_bridge.py" &
      BRIDGE_PID=$!

      for _ in $(seq 1 40); do
        if ! kill -0 "${BRIDGE_PID}" 2>/dev/null; then
          echo "⚠️ El puente Gemini Web se cerró inesperadamente." >&2
          break
        fi
        if "${GEMINI_WEB_PY}" -c "import urllib.request, os; req=urllib.request.Request('${MEI_GEMINI_WEB_URL}/health', headers={'X-Mei-Bridge-Token': os.environ['MEI_GEMINI_WEB_TOKEN']}); urllib.request.urlopen(req, timeout=1)" 2>/dev/null; then
          break
        fi
        sleep 0.5
      done
    else
      echo "⚠️ Detectado .env con cookies de Gemini Web, pero falta python3 (sudo pacman -S python)." >&2
    fi
  fi
fi

NODE_PERM_ARGS=(
  --permission
  "--allow-fs-read=${PROJECT_DIR}"
  "--allow-fs-write=${PROJECT_DIR}/runtime"
  --allow-child-process
)

if node --help 2>/dev/null | grep -q -- '--allow-net'; then
  NODE_PERM_ARGS+=(--allow-net)
fi

if ! command -v bwrap >/dev/null 2>&1; then
  echo "⚠️ bubblewrap (bwrap) no está instalado. Instálalo en Arch con: sudo pacman -S bubblewrap" >&2
  echo "   Ejecutando solo con aislamiento Node.js --permission..." >&2
  node "${NODE_PERM_ARGS[@]}" "${PROJECT_DIR}/src/index.ts"
  exit $?
fi

BWRAP_ARGS=(
  --unshare-pid
  --die-with-parent
  --ro-bind /usr /usr
  --symlink usr/lib /lib
  --symlink usr/lib /lib64
  --symlink usr/bin /bin
  --symlink usr/bin /sbin
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --ro-bind /etc/resolv.conf /etc/resolv.conf
  --ro-bind /etc/hosts /etc/hosts
  --ro-bind /etc/ssl /etc/ssl
  --ro-bind /etc/ca-certificates /etc/ca-certificates
  --ro-bind "${PROJECT_DIR}" /app
  --bind "${PROJECT_DIR}/runtime" /app/runtime
  --chdir /app
  --clearenv
  --setenv PATH "/usr/bin:/bin"
  --setenv HOME "/app/runtime"
  --setenv TMPDIR "/app/runtime/tmp"
  --setenv LANG "C.UTF-8"
  --setenv TERM "${TERM:-xterm-256color}"
)

if [[ -f /etc/nsswitch.conf ]]; then
  BWRAP_ARGS+=(--ro-bind /etc/nsswitch.conf /etc/nsswitch.conf)
fi

# Hide raw .env cookies from the sandboxed Node process (only the Python bridge reads .env)
if [[ -f "${PROJECT_DIR}/.env" ]]; then
  BWRAP_ARGS+=(--ro-bind /dev/null /app/.env)
fi

# Pass through non-secret config vars via argv
for var in MEI_AI_PROVIDER MEI_DEEPSEEK_MODEL MEI_DEEPSEEK_BASE_URL MEI_LOG_LEVEL MEI_GEMINI_WEB_URL MEI_MAX_VIDEO_MB MEI_MAX_CONCURRENCY MEI_ADMIN_NUMBERS; do
  if [[ -n "${!var:-}" ]]; then
    BWRAP_ARGS+=(--setenv "${var}" "${!var}")
  fi
done

# Pass secrets via bwrap --args FD (NUL-delimited) so they never appear in /proc/<pid>/cmdline (CWE-214)
BWRAP_SECRET_ARGS=()
for secret_var in DEEPSEEK_API_KEY MEI_GEMINI_WEB_TOKEN; do
  if [[ -n "${!secret_var:-}" ]]; then
    BWRAP_SECRET_ARGS+=(--setenv "${secret_var}" "${!secret_var}")
  fi
done

SANDBOX_NODE_ARGS=(
  --permission
  --allow-fs-read=/app
  --allow-fs-write=/app/runtime
  --allow-child-process
)

if /usr/bin/node --help 2>/dev/null | grep -q -- '--allow-net'; then
  SANDBOX_NODE_ARGS+=(--allow-net)
fi

if [[ "${#BWRAP_SECRET_ARGS[@]}" -gt 0 ]]; then
  exec 3< <(printf '%s\0' "${BWRAP_SECRET_ARGS[@]}")
  bwrap "${BWRAP_ARGS[@]}" --args 3 \
    /usr/bin/node \
    "${SANDBOX_NODE_ARGS[@]}" \
    /app/src/index.ts
else
  bwrap "${BWRAP_ARGS[@]}" \
    /usr/bin/node \
    "${SANDBOX_NODE_ARGS[@]}" \
    /app/src/index.ts
fi
