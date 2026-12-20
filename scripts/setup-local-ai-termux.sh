#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

# Instala llama.cpp (llama-server) y descarga un modelo GGUF ligero optimizado para Redmi 9T (4 GB RAM, ARM64)
# Por defecto: Qwen2.5-1.5B-Instruct-Q4_K_M (~1.0 GB, ~1.2 GB RAM)
# Si Android cierra Termux por poca RAM, usa el modo ultra-ligero:
#   MEI_TERMUX_MODEL=0.5b bash scripts/setup-local-ai-termux.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODELS_DIR="${PROJECT_DIR}/runtime/models"
LLAMA_DIR="${HOME}/llama.cpp"

CHOICE="${MEI_TERMUX_MODEL:-1.5b}"
if [[ "${CHOICE}" == "0.5b" ]]; then
  MODEL_FILE="qwen2.5-0.5b-instruct-q4_k_m.gguf"
  MODEL_URL="https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf"
else
  MODEL_FILE="qwen2.5-1.5b-instruct-q4_k_m.gguf"
  MODEL_URL="https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf"
fi

echo "📦 Instalando compilador y herramientas para llama.cpp en Termux..."
pkg update -y
pkg install -y git cmake clang make curl

if [[ ! -d "${LLAMA_DIR}" ]]; then
  echo "⬇️ Clonando llama.cpp..."
  git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "${LLAMA_DIR}"
fi

echo "🔨 Compilando llama-server para ARM64 (puede tardar unos minutos en Redmi 9T)..."
cmake -S "${LLAMA_DIR}" -B "${LLAMA_DIR}/build" \
  -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_SERVER=ON
cmake --build "${LLAMA_DIR}/build" --target llama-server -j4

mkdir -p "${MODELS_DIR}"
chmod 700 "${MODELS_DIR}"

if [[ ! -f "${MODELS_DIR}/${MODEL_FILE}" ]]; then
  echo "⬇️ Descargando ${MODEL_FILE}..."
  curl -L --fail --progress-bar -o "${MODELS_DIR}/${MODEL_FILE}" "${MODEL_URL}"
fi

echo ""
echo "✅ IA local para Redmi 9T instalada."
echo "1) En una pestaña de Termux arranca el servidor local:"
echo "   bash scripts/start-local-ai-termux.sh"
echo "2) En otra pestaña de Termux arranca Mei-Bot:"
echo "   bash scripts/start-termux.sh"
