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
export MEI_LOCAL_LLM_URL="${MEI_LOCAL_LLM_URL:-http://127.0.0.1:8080/v1}"
export MEI_LOCAL_LLM_MODEL="${MEI_LOCAL_LLM_MODEL:-qwen2.5:1.5b}"
export TMPDIR="${PROJECT_DIR}/runtime/tmp"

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
    export MEI_AI_PROVIDER="${MEI_AI_PROVIDER:-local}"
  fi
else
  export MEI_AI_PROVIDER="${MEI_AI_PROVIDER:-local}"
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
