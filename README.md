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
| `.r` / `.c` / `.cd` | **Minijuego de cartas anime (solo en grupos, sin repetidas por grupo):** `.r` tira una carta única del grupo (3 cada 15 min); `.c` respondiendo a la foto la reclama (1 cada 15 min, 15 s de protección, expira en 2 min); `.cd` muestra tus tiempos de enfriamiento y monedas de ese grupo. Las cartas obtenidas en un grupo pertenecen solo a ese grupo. |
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

## IA con Gemini Web Persistente (100% Python estándar · 0 dependencias) y Memoria de Grupo

Mei-Bot utiliza exclusivamente **Gemini Web persistente** mediante un puente local ligero en Python puro (`scripts/gemini_web_bridge.py` en `127.0.0.1:8085`, **Flash + HTTPS Keep-Alive, ~15 MB RAM, sin `pip` ni Rust**), y aprende de forma local en SQLite los modismos y datos de los miembros de cada grupo (`group_style_memory` + `user_memory_facts`) para sonar natural y humana:

1. Asegúrate de tener `python3` instalado (`pkg install -y python` en Termux o `sudo pacman -S python` en Arch).
2. Guarda las cookies de tu cuenta secundaria en `.env` (`chmod 600`, ignorado por `.gitignore`):
   ```bash
   GEMINI_COOKIE_1PSID="g.a000...0076."
   GEMINI_COOKIE_1PSIDTS="sidts-..."
   MEI_GEMINI_WEB_URL=http://127.0.0.1:8085
   ```
3. Inicia normalmente con `./scripts/start-arch-sandbox.sh` (Arch) o `bash scripts/start-termux.sh` (Termux): el script levanta y cierra el puente Python automáticamente junto con el bot.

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
