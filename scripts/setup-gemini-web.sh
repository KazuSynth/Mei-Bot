#!/usr/bin/env bash
set -euo pipefail

# Ensures Python 3 is installed for Mei-Bot's zero-dependency Gemini Web Bridge.
# Works natively on Termux (ARM64 Android) and Arch Linux without compiling Rust/C packages!

if [[ -n "${TERMUX_VERSION:-}" || "${PREFIX:-}" == *"com.termux"* ]]; then
  if ! command -v python3 >/dev/null 2>&1; then
    echo "📱 Termux detectado: instalando python..."
    pkg update -y
    pkg install -y python
  fi
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "❌ python3 no encontrado. En Arch instala: sudo pacman -S python" >&2
  exit 1
fi

echo "✅ Python 3 detectado: $(python3 --version)"
echo "✅ El puente Gemini Web usa 100% la biblioteca estándar de Python (no requiere pip, Rust ni compilar nada)."
echo "   Solo guarda GEMINI_COOKIE_1PSID y GEMINI_COOKIE_1PSIDTS en .env (chmod 600) e inicia Mei-Bot normalmente."
