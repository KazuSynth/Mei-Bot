#!/usr/bin/env bash
set -euo pipefail

# Instala y configura la IA local ligera para Mei-Bot en Arch Linux (laptop sin GPU dedicada)
# Modelo por defecto: qwen2.5:1.5b (~986 MB en Q4_K_M, excelente español, ~1.2 GB RAM)
# Alternativa aún más ligera: MEI_LOCAL_LLM_MODEL=qwen2.5:0.5b ./scripts/setup-local-ai-arch.sh

MODEL="${MEI_LOCAL_LLM_MODEL:-qwen2.5:1.5b}"

if ! command -v ollama >/dev/null 2>&1; then
  echo "📦 Instalando Ollama desde los repositorios oficiales de Arch Linux..."
  sudo pacman -S --needed ollama
fi

if ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  echo "🚀 Iniciando servicio ollama en 127.0.0.1:11434..."
  if systemctl is-enabled ollama >/dev/null 2>&1 || systemctl list-unit-files ollama.service >/dev/null 2>&1; then
    sudo systemctl enable --now ollama
  else
    OLLAMA_HOST=127.0.0.1:11434 nohup ollama serve >/tmp/ollama-mei.log 2>&1 &
    sleep 3
  fi
fi

echo "⬇️ Descargando modelo ligero ${MODEL}..."
ollama pull "${MODEL}"

echo ""
echo "✅ IA local lista en http://127.0.0.1:11434/v1 con el modelo ${MODEL}."
echo "▶️ Ahora ejecuta: ./scripts/start-arch-sandbox.sh"
