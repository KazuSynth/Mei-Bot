# ✨ Mei-Bot (WhatsApp Local — Arch Linux & Termux)

Bot local de WhatsApp con personalidad de **Mei** (*Pokémon Negro 2 / Blanco 2*, Teselia), diseñado para ejecutarse de forma privada y aislada en **Arch Linux** o **Termux (F-Droid)** usando una cuenta secundaria de WhatsApp.

## Comandos disponibles

| Comando | Descripción |
| --- | --- |
| `.start` / `.start <código>` | Autoriza el bot en el chat actual mediante un **código OTP de 1 uso** mostrado en tu terminal de Termux/Arch (o clave privada opcional solo en DM). |
| `.user <username>` | **Único comando de registro (obligatorio 1ª vez):** vincula un **username único de una sola palabra (sin espacios)** a tu **número de WhatsApp** y otorga permiso persistente para usar el bot y la IA. |
| `.stop` | Desactiva el bot en el chat actual. |
| `.s` | Convierte una imagen, GIF o video (máx. 30 s, CFR fluido sin lag) en sticker WebP **1:1 recortado al centro** con metadatos de **Mei ✨ • Teselia**. |
| `.sa` | **Sticker nativo con audio de WhatsApp (video y audio máx. 30 s):** responde `.sa` a un video con sonido, o combina una imagen/sticker + nota de voz/audio (en 1 o 2 pasos). |
| `.chat [mensaje]` | *(Solo en privado)* Inicia/continúa la charla con **Gemini (`gemini-helium`)** en rol natural de Mei. |
| `.newchat [mensaje]` | *(Solo en privado)* Borra el hilo actual en SQLite y comienza una nueva conversación desde cero. |
| `.endchat` | *(Solo en privado)* Pausa el modo charla continua. |
| *(Chat persistente en grupos)* | En **grupos**, el mismo hilo se mantiene siempre persistente y Mei registra el **username** de cada participante para distinguir quién habla; responde al mencionarla con `@` o responder a un mensaje suyo. |
| `.tk <url>` | Descarga videos de **TikTok** (`tiktok.com`, `vm.tiktok.com`, `vt.tiktok.com`) con protección anti-SSRF. |
| `.x <url>` | Descarga videos de **X / Twitter** (`x.com`, `twitter.com`, `t.co`, `vxtwitter.com`, `fxtwitter.com`). |
| `.yt <url>` | Descarga videos y Shorts de **YouTube** (`youtube.com`, `youtu.be`, `m.youtube.com`) con bloqueo de livestreams y límite de 35 MB. |
| `.ig <url>` | Descarga Reels y videos públicos de **Instagram** (`instagram.com`, `ddinstagram.com`, `instagramez.com`) con protección anti-SSRF. |
| `.r` / `.c` | **Minijuego de cartas anime (Jikan v4 / AniList):** `.r` tira una carta aleatoria (3 tiradas cada 15 min, caché SQLite, imágenes directas en memoria sin disco); `.c` respondiendo a la foto la reclama (1 cada 30 min, 15 s de protección para quien tiró, expira en 2 min, transacción atómica). |
| `.inv` / `.coleccion` `[rareza]` | Muestra tus cartas numeradas (con filtro opcional: `comun`, `raro`, `epico`, `legendario`, `mitico`) y tu saldo de monedas. |
| `.card <nº>` / `.vender` | `.card` muestra la foto y ficha completa; `.vender <nº>` vende al bot al valor base; `.vender <nº> @usuario <precio>` + `.comprar` (o `.aceptar`) vende a otro jugador con precio libre **sin triplicar** el valor base (`< 3x`). |
| `.trade @usuario <tu_nº> <su_nº>` / `.aceptar` | Intercambio atómico de cartas entre dos usuarios registrados en un grupo (expira en 60 s). |
| `.admin` | *(Solo admins)* Panel de administración: chats activos/bloqueados, `.admin quitar`, `.admin permitir`, `.admin ia local\|gemini`, y gestión de admins (`.admin add` / `.admin quitaradmin` **exclusivo del admin principal**). |
| `.ls` *(o `.admin ls`)* | *(Solo admins)* Muestra la lista numerada de usuarios registrados para borrar su user (`.admin borraruser <nº\|user\|tel>`) o banearlos del bot por **30 minutos** (`.admin ban30 <nº\|user\|tel>`, desbanear con `.admin unbanuser`). |
| `.iaoff` / `.iaon` | *(Solo administrador)* Detiene o reactiva la IA (Gemini) globalmente en todos los chats y grupos (persistente en SQLite; stickers y descargas siguen activos). |
| `.status` | Muestra uptime, memoria RSS, chats autorizados/bloqueados y estado de `ffmpeg` / `yt-dlp`. |
| `.help` / `.menu` | Muestra el menú de ayuda de Mei desde Teselia usando la **foto de perfil** del bot. |
| *(Automático en grupos)* | **Bienvenida y despedida** automáticas en grupos autorizados usando la **foto de perfil** del usuario que entra o sale. |

---

## IA con Gemini Web Persistente (Opción A — Puente Python) y Respaldo Local

Mei-Bot soporta **Gemini Web persistente** mediante un puente local ligero en Python puro (`scripts/gemini_web_bridge.py` en `127.0.0.1:8085`, **100% biblioteca estándar de Python 3 — cero `pip`, cero Rust/C**, ~15 MB de RAM), guardando las sesiones en SQLite para mantener memoria persistente entre reinicios, tanto en **Arch Linux** como en **Termux (Redmi 9T)**:

1. Asegúrate de tener `python3` instalado (en Termux basta `pkg install -y python`, o corre `bash scripts/setup-gemini-web.sh`).
2. Guarda las cookies de tu cuenta secundaria en `.env` (`chmod 600`, ignorado por `.gitignore`):
   ```bash
   GEMINI_COOKIE_1PSID="g.a000...0076."
   GEMINI_COOKIE_1PSIDTS="sidts-..."
   MEI_AI_PROVIDER=gemini_web
   ```
3. Inicia normalmente con `./scripts/start-arch-sandbox.sh` (Arch) o `bash scripts/start-termux.sh` (Termux): el script levanta y cierra el puente Python automáticamente junto con el bot.
   - Desde WhatsApp puedes cambiar de motor cuando quieras con `.admin ia web` o `.admin ia local`.

### IA Local alternativa (Laptop Arch Linux & Redmi 9T Termux)

Mei-Bot usa **IA 100% local por defecto** mediante un modelo ligero cuantizado **Q4_K_M** (`qwen2.5:1.5b`, ~1 GB de disco / ~1.2 GB RAM) y una **cola FIFO global (1 petición a la vez)** compartida entre todos los grupos y chats privados para que ni tu laptop ni tu Redmi 9T (4 GB RAM) se saturen. Si llegan varias peticiones juntas, Mei asigna turno (`#1`, `#2`, …) y responde en estricto orden de llegada.

### En tu laptop con Arch Linux (Ollama)
```bash
./scripts/setup-local-ai-arch.sh
```
Luego inicia Mei-Bot normalmente con `./scripts/start-arch-sandbox.sh`.

### En tu Redmi 9T con Termux F-Droid (`llama.cpp`)
1. Instala y compila el servidor nativo ARM64 + descarga el modelo ligero:
   ```bash
   bash scripts/setup-local-ai-termux.sh
   ```
   *(Si Android cierra Termux por poca RAM, usa el modelo ultra-ligero de ~450 MB: `MEI_TERMUX_MODEL=0.5b bash scripts/setup-local-ai-termux.sh`)*
2. En una pestaña de Termux arranca la IA local:
   ```bash
   bash scripts/start-local-ai-termux.sh
   ```
3. En otra pestaña de Termux arranca Mei-Bot:
   ```bash
   bash scripts/start-termux.sh
   ```

*(Opcional: si además configuraste una API Key de Gemini, el admin puede alternar en cualquier momento desde WhatsApp con `.admin ia local` o `.admin ia gemini`).*

---

## Instalación en Arch Linux (con Sandbox `bubblewrap`)

1. Instala dependencias del sistema:
   ```bash
   sudo pacman -S nodejs npm ffmpeg yt-dlp bubblewrap
   ```
2. Instala las dependencias de Node.js (con scripts de terceros bloqueados por `.npmrc`):
   ```bash
   npm ci --ignore-scripts
   ```
3. Arranca Mei-Bot **aislado del resto de tus archivos**:
   ```bash
   ./scripts/start-arch-sandbox.sh
   ```
   > `start-arch-sandbox.sh` combina **bubblewrap (`bwrap`)** (sin montar tu `$HOME`) y **`node --permission`** para impedir que el bot lea o escriba fuera de `Mei-Bot/runtime`.

Opcionalmente puedes instalar la unidad endurecida de `systemd --user` ubicada en `scripts/mei-bot.service`.

---

## Instalación en Termux (F-Droid)

> 🛡️ **Regla importante de privacidad:** **NO ejecutes `termux-setup-storage`** ni otorgues permiso de almacenamiento de Android a Termux si lo dedicas al bot. Así el kernel de Android bloquea cualquier acceso a `/sdcard`, fotos y descargas personales.

1. Instala Termux desde **F-Droid** (no desde Play Store).
2. Clona/copia el repositorio y ejecuta el instalador:
   ```bash
   bash scripts/setup-termux.sh
   ```
3. Inicia Mei-Bot aislado con `termux-wake-lock` + `node --permission`:
   ```bash
   bash scripts/start-termux.sh
   ```

---

## Primer arranque (Sin contraseña de inicio)

Al ejecutar el bot por primera vez en Termux o Arch Linux, te pedirá una sola vez:
1. **Gemini API Key de tu cuenta de Google:** créala gratis en https://aistudio.google.com/app/apikey.
2. **Número de WhatsApp administrador:** tu número principal (sin `+`) para usar `.admin` (la cuenta del bot también es admin).
3. **Clave opcional de DM para `.start`:** opcional (por defecto usa únicamente códigos OTP temporales de 1 uso generados en tu terminal).
4. **Número de WhatsApp secundario:** opcional para vincular mediante **Pairing Code** de 8 dígitos (ideal en Termux); si lo dejas vacío, muestra un **código QR** en terminal.

La configuración se guarda en `runtime/data/config.json` con permisos estrictos `chmod 0600` y en los siguientes inicios Mei-Bot arranca **directamente sin pedir contraseña**.

---

## Verificación y pruebas

```bash
npm run typecheck       # Verificación estricta de TypeScript
npm test                # Pruebas unitarias, de seguridad y de integración FFmpeg
npm run audit:security  # Auditoría de vulnerabilidades en dependencias
```

Consulta [SECURITY.md](SECURITY.md) para el modelo de amenazas (STRIDE + OWASP Top 10 / LLM Top 10) y medidas de endurecimiento.
# Mei-Bot
