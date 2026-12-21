#!/usr/bin/env bash
set -euo pipefail

# Installs the isolated Python virtual environment for Mei-Bot's Gemini Web Bridge
# Works on both Arch Linux and Termux (F-Droid).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
VENV_DIR="${PROJECT_DIR}/runtime/venv-gemini"

if [[ -n "${TERMUX_VERSION:-}" || "${PREFIX:-}" == *"com.termux"* ]]; then
  echo "📱 Termux detectado: instalando dependencias Python para el puente Gemini Web..."
  pkg update -y
  pkg install -y python python-pip rust binutils libffi openssl
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "❌ python3 no encontrado. En Arch instala: sudo pacman -S python" >&2
  exit 1
fi

mkdir -p "${PROJECT_DIR}/runtime"
chmod 700 "${PROJECT_DIR}/runtime"

echo "🐍 Creando entorno virtual en ${VENV_DIR}..."
python3 -m venv "${VENV_DIR}"

echo "📦 Instalando gemini-webapi, fastapi y uvicorn..."
"${VENV_DIR}/bin/pip" install --no-cache-dir --upgrade gemini-webapi fastapi uvicorn

echo "✅ Puente Gemini Web instalado correctamente."
echo "   Guarda GEMINI_COOKIE_1PSID y GEMINI_COOKIE_1PSIDTS en .env (chmod 600) e inicia Mei-Bot normalmente."
