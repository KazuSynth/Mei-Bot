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

# Auto-start local Python Gemini Web bridge when .env has cookies and venv is installed
GEMINI_WEB_VENV_PY="${PROJECT_DIR}/runtime/venv-gemini/bin/python3"
GEMINI_WEB_PORT="${MEI_GEMINI_WEB_PORT:-8085}"
if [[ -f "${PROJECT_DIR}/.env" ]] && grep -qE '^GEMINI_COOKIE_1PSID=' "${PROJECT_DIR}/.env"; then
  if [[ -x "${GEMINI_WEB_VENV_PY}" ]]; then
    export MEI_GEMINI_WEB_PORT="${GEMINI_WEB_PORT}"
    export MEI_GEMINI_WEB_URL="http://127.0.0.1:${GEMINI_WEB_PORT}"
    export MEI_GEMINI_WEB_TOKEN="$("${GEMINI_WEB_VENV_PY}" -c 'import secrets; print(secrets.token_hex(16))')"
    export MEI_AI_PROVIDER="${MEI_AI_PROVIDER:-gemini_web}"

    echo "🐍 Iniciando puente local Gemini Web en ${MEI_GEMINI_WEB_URL}..."
    "${GEMINI_WEB_VENV_PY}" "${PROJECT_DIR}/scripts/gemini_web_bridge.py" &
    BRIDGE_PID=$!

    for _ in $(seq 1 30); do
      if ! kill -0 "${BRIDGE_PID}" 2>/dev/null; then
        echo "⚠️ El puente Gemini Web se cerró inesperadamente." >&2
        break
      fi
      if "${GEMINI_WEB_VENV_PY}" -c "import urllib.request, os; req=urllib.request.Request('${MEI_GEMINI_WEB_URL}/health', headers={'X-Mei-Bridge-Token': os.environ['MEI_GEMINI_WEB_TOKEN']}); urllib.request.urlopen(req, timeout=1)" 2>/dev/null; then
        break
      fi
      sleep 0.5
    done
  else
    echo "⚠️ Detectado .env con cookies de Gemini Web, pero falta el entorno Python." >&2
    echo "   Instálalo una vez con: bash scripts/setup-gemini-web.sh" >&2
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

# Pass through optional config vars (never raw Google cookies)
for var in MEI_LOG_LEVEL MEI_AI_PROVIDER MEI_LOCAL_LLM_URL MEI_LOCAL_LLM_MODEL MEI_GEMINI_WEB_URL MEI_GEMINI_WEB_TOKEN MEI_GEMINI_MODEL MEI_MAX_VIDEO_MB MEI_MAX_CONCURRENCY MEI_ADMIN_NUMBERS; do
  if [[ -n "${!var:-}" ]]; then
    BWRAP_ARGS+=(--setenv "${var}" "${!var}")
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

bwrap "${BWRAP_ARGS[@]}" \
  /usr/bin/node \
  "${SANDBOX_NODE_ARGS[@]}" \
  /app/src/index.ts
