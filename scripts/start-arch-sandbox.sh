#!/usr/bin/env bash
set -euo pipefail

# Hardened Arch Linux launcher for Mei-Bot
# Layer 1: bubblewrap (bwrap) isolates filesystem so Mei-Bot CANNOT see $HOME or personal files
# Layer 2: Node.js --permission confines fs access strictly to /app (ro) and /app/runtime (rw)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

mkdir -p "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"
chmod 700 "${PROJECT_DIR}/runtime" "${PROJECT_DIR}/runtime/data" "${PROJECT_DIR}/runtime/wa-auth" "${PROJECT_DIR}/runtime/tmp"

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
  exec node "${NODE_PERM_ARGS[@]}" "${PROJECT_DIR}/src/index.ts"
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

# Pass through optional non-secret config vars if present
for var in MEI_LOG_LEVEL MEI_AI_PROVIDER MEI_LOCAL_LLM_URL MEI_LOCAL_LLM_MODEL MEI_GEMINI_MODEL MEI_MAX_VIDEO_MB MEI_MAX_CONCURRENCY MEI_ADMIN_NUMBERS; do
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

exec bwrap "${BWRAP_ARGS[@]}" \
  /usr/bin/node \
  "${SANDBOX_NODE_ARGS[@]}" \
  /app/src/index.ts
