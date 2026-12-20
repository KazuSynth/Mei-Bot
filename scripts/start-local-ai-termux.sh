#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

# Arranca llama-server afinado para Redmi 9T (Snapdragon 662 / 4 GB RAM) en 127.0.0.1:8080
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODELS_DIR="${PROJECT_DIR}/runtime/models"
LLAMA_BIN="${HOME}/llama.cpp/build/bin/llama-server"

if [[ ! -x "${LLAMA_BIN}" ]]; then
  echo "❌ No encontré llama-server en ${LLAMA_BIN}. Ejecuta primero: bash scripts/setup-local-ai-termux.sh" >&2
  exit 1
fi

MODEL_PATH="$(find "${MODELS_DIR}" -maxdepth 1 -name '*.gguf' | head -n 1 || true)"
if [[ -z "${MODEL_PATH}" ]]; then
  echo "❌ No encontré ningún modelo .gguf en ${MODELS_DIR}. Ejecuta: bash scripts/setup-local-ai-termux.sh" >&2
  exit 1
fi

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
  trap 'termux-wake-unlock || true' EXIT
fi

echo "🧠 Iniciando IA local (llama-server) en http://127.0.0.1:8080/v1"
echo "   Modelo: $(basename "${MODEL_PATH}") · Hilos: 4 · Contexto: 2048 · Slots: 1"

# --parallel 1 asegura uso mínimo de RAM (Mei-Bot ya gestiona la cola FIFO)
exec "${LLAMA_BIN}" \
  -m "${MODEL_PATH}" \
  --host 127.0.0.1 \
  --port 8080 \
  -t 4 \
  -c 2048 \
  --parallel 1
