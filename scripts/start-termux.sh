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

# Prevent Android from killing the process when screen turns off
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
  trap 'termux-wake-unlock || true' EXIT
fi

export MEI_MAX_CONCURRENCY="${MEI_MAX_CONCURRENCY:-1}"
export MEI_MAX_VIDEO_MB="${MEI_MAX_VIDEO_MB:-30}"
export MEI_AI_PROVIDER="${MEI_AI_PROVIDER:-local}"
export MEI_LOCAL_LLM_URL="${MEI_LOCAL_LLM_URL:-http://127.0.0.1:8080/v1}"
export MEI_LOCAL_LLM_MODEL="${MEI_LOCAL_LLM_MODEL:-qwen2.5:1.5b}"
export TMPDIR="${PROJECT_DIR}/runtime/tmp"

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

exec node "${NODE_PERM_ARGS[@]}" "${PROJECT_DIR}/src/index.ts"
