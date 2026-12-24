#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

# Hardened Termux (F-Droid) launcher for Mei-Bot
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

mkdir -p "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"
chmod 700 "${PROJECT_DIR}/runtime" "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"

if [[ -d "${HOME}/storage" ]]; then
  echo "⚠️ AVISO: Detectado ~/storage en Termux. Para máximo aislamiento del teléfono,"
  echo "   revoca el permiso de Almacenamiento a Termux en Ajustes de Android."
fi

BRIDGE_PID=""
cleanup_termux() {
  if [[ -n "${BRIDGE_PID}" ]] && kill -0 "${BRIDGE_PID}" 2>/dev/null; then
    kill "${BRIDGE_PID}" 2>/dev/null || true
    wait "${BRIDGE_PID}" 2>/dev/null || true
  fi
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock || true
  fi
}

# Prevent Android from killing the process when screen turns off
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi
trap cleanup_termux EXIT INT TERM

export MEI_MAX_CONCURRENCY="${MEI_MAX_CONCURRENCY:-1}"
export MEI_MAX_VIDEO_MB="${MEI_MAX_VIDEO_MB:-30}"
export TMPDIR="${PROJECT_DIR}/runtime/tmp"

# Auto-start zero-dependency Python Gemini Web bridge when .env has cookies
GEMINI_WEB_PY="$(command -v python3 || true)"
GEMINI_WEB_PORT="${MEI_GEMINI_WEB_PORT:-8085}"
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
    echo "⚠️ Detectado .env con cookies de Gemini Web, pero falta python3 (pkg install -y python)." >&2
  fi
else
  echo "⚠️ Falta .env con GEMINI_COOKIE_1PSID para la IA de Gemini Web." >&2
fi

cd "${PROJECT_DIR}"

# Node.js native permission model: strictly confined to Mei-Bot directory
NODE_PERM_ARGS=(
  --permission
  "--allow-fs-read=${PROJECT_DIR}"
  "--allow-fs-write=${PROJECT_DIR}/runtime"
  --allow-child-process
)

if node --help 2>/dev/null | grep -q -- '--allow-net'; then
  NODE_PERM_ARGS+=(--allow-net)
fi

node "${NODE_PERM_ARGS[@]}" "${PROJECT_DIR}/src/index.ts"
