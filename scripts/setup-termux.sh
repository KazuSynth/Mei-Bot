#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

# Setup script for Mei-Bot on Termux (F-Droid)
# SECURITY NOTE: Do NOT run `termux-setup-storage` and do NOT grant Android Storage permission
# to Termux if this Termux instance is dedicated to Mei-Bot — Android's kernel will block access
# to /sdcard, gallery, and personal downloads completely.

echo "✨ Instalando dependencias de Mei-Bot en Termux (F-Droid)..."
pkg update -y
pkg install -y nodejs-lts ffmpeg python

echo "🎬 Instalando/actualizando yt-dlp..."
pip install --upgrade yt-dlp

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

echo "📦 Instalando paquetes Node.js con scripts de terceros bloqueados (--ignore-scripts)..."
npm ci --ignore-scripts

mkdir -p runtime/data runtime/wa-auth runtime/tmp
chmod 700 runtime runtime/data runtime/wa-auth runtime/tmp

echo ""
echo "✅ Instalación completa."
echo "🛡️ Recordatorio de seguridad: NO ejecutes 'termux-setup-storage' para mantener aislados tus archivos personales."
echo "▶️ Inicia Mei-Bot con: bash scripts/start-termux.sh"
