# 🛡️ Análisis de Seguridad y Modelo de Amenazas — Mei-Bot

Auditoría realizada aplicando las skills `security-and-hardening`, `auth-implementation-patterns` y `ai-prompt-engineering-safety-review`.

## 1. Fronteras de Confianza (Trust Boundaries)

1. **Mensajes entrantes de WhatsApp** (texto, URLs, imágenes, videos, metadatos de grupos): **100% no confiables**.
2. **Respuestas del LLM (Gemini)**: tratadas como **salida no confiable** (OWASP LLM05), sanitizadas y nunca pasadas a shell, SQL ni `eval`.
3. **Subprocesos externos (`ffmpeg`, `ffprobe`, `yt-dlp`)**: ejecutados siempre con `execFile(..., { shell: false })`, timeouts estrictos, entorno mínimo y archivos temporales en sandbox aislado.
4. **Almacenamiento local (`runtime/`)**: contiene bóveda cifrada (`vault.enc.json`, `0600`), sesión de WhatsApp (`wa-auth/`) y SQLite (`mei-bot.sqlite`). Gitignorado por completo.

## 2. Matriz STRIDE y Controles Implementados

| Amenaza | Vector en Mei-Bot | Mitigación implementada |
| --- | --- | --- |
| **Spoofing** | Terceros intentando activar o usar el bot en otro chat | Chats no autorizados son ignorados en silencio. `.start` requiere OTP criptográfico de 6 dígitos (1 uso, TTL 120s) impreso solo en tu terminal local; comparación `timingSafeEqual`. |
| **Tampering** | Manipulación de la bóveda local o inyección SQL/CLI | Bóveda cifrada con **AES-256-GCM** (integridad autenticada + AAD) y clave derivada con **scrypt**. Todas las consultas `node:sqlite` son parametrizadas. `yt-dlp` usa `--` antes de la URL + `--no-exec`. |
| **Repudiation** | Intentos de fuerza bruta sobre `.start` | Registro estructurado con `pino` (con redacción automática de secretos) + persistencia de intentos fallidos y bloqueo de 15 minutos tras 3 fallos en SQLite. |
| **Information Disclosure** | Contraseña expuesta en historial de grupos, fuga de API Key o acceso a archivos del dispositivo | Contraseñas fijas **bloqueadas en grupos** (solo OTP 1 uso). Borrado automático del mensaje `.start <código>`. Secretos redactados en logs y nunca inyectados al prompt de Gemini. Aislamiento en 3 capas: `TempSandbox` + `node --permission` + `bubblewrap` (Arch) / sin `termux-setup-storage` (Termux). |
| **Denial of Service** | Videos gigantes, playlists, spam de stickers o abuso de cuota Gemini | Límites de tamaño (`25 MB` stickers, `35 MB` videos, `<500 KB` WebP animado), `--no-playlist`, `--max-downloads 1`, timeouts (45–60s), `Semaphore` de concurrencia y `SlidingWindowLimiter` por usuario. |
| **Elevation of Privilege** | SSRF hacia `127.0.0.1` / LAN / metadatos cloud o *path traversal* | `url-validator.ts` valida esquema `https:`, allowlist estricta de hosts oficiales y resolución DNS bloqueando IPs privadas/loopback/link-local IPv4 e IPv6. `TempSandbox` resuelve symlinks (`realpath`) y exige marcador de propiedad antes de borrar. |

## 3. Controles OWASP Top 10 for LLM Applications (2025)

- **LLM01 (Prompt Injection):** El rol de Mei en `src/services/mei-persona.ts` separa las instrucciones del sistema (`system_instruction`) del texto del usuario e instruye explícitamente rechazar intentos de anulación. El bot no concede herramientas locales ni ejecución de código al LLM.
- **LLM02 / LLM07 (Sensitive Info / System Prompt Leakage):** La API key, contraseña maestra y rutas locales nunca entran al contexto del modelo.
- **LLM05 (Improper Output Handling):** `sanitizeLlmOutput()` elimina bytes nulos, caracteres de control y limita longitud antes de enviar texto plano a WhatsApp.
- **LLM10 (Unbounded Consumption):** Límite de 2,500 caracteres por mensaje de entrada, rate limiting por usuario, pausa automática tras 20 min de inactividad y ventana acotada de historial en SQLite con retención TTL de 7 días.

## 4. Seguridad de Cadena de Suministro (Supply Chain)

- `.npmrc` fuerza `ignore-scripts=true` por defecto (cero ejecución automática de `postinstall` de terceros).
- Cero dependencias nativas C++ (`sharp`, `better-sqlite3`, Puppeteer/Chromium eliminados) reduciendo superficie de ataque y problemas en ARM64/Termux.
- `zod` actualizado a `^4.6.7` para remediar **GHSA-mrhx-c7xc-m3w5** (alta severidad en `<4.6.6`).
- Auditoría verificada con `npm audit`: **0 vulnerabilidades**.
