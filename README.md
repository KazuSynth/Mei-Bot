<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Mei-Bot — Bot local y aislado de WhatsApp para Arch Linux y Termux con IA por Gemini Web (Flash y Pro), memoria de grupo, acciones autónomas, stickers con audio nativo, descargas anti-SSRF y cartas anime por AniList">
</p>

<p align="center">
  <strong>Bot local y aislado de WhatsApp para Arch Linux y Termux:</strong> IA conversacional por Gemini Web con memoria de grupo, stickers con audio, descargas anti-SSRF y cartas anime por AniList — sin dependencias C++/Rust.
</p>

<p align="center">
  <code>v1.0.0 · Mantenimiento activo</code> ·
  <code>Node.js &gt;= 22.12</code> ·
  <code>74 tests verificados</code> ·
  <code>Uso personal (sin licencia abierta)</code>
</p>

<p align="center">
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#arquitectura-y-aislamiento">Arquitectura</a> ·
  <a href="#comandos">Comandos</a> ·
  <a href="#ia-memoria-y-acciones-autónomas">IA y memoria</a> ·
  <a href="./SECURITY.md">Seguridad</a>
</p>

---

## Por qué Mei-Bot

Muchos bots de WhatsApp en Node.js exigen permisos amplios sobre tu disco, arrastran binarios nativos (`sharp`, `better-sqlite3`, Chromium) que se rompen en Termux ARM64 o dependen de APIs de pago por token.

**Mei-Bot** prioriza portabilidad y aislamiento real en tu propio equipo o teléfono:

- **Cero binarios C++/Rust y cero paquetes `pip`:** usa `node:sqlite` integrado de Node.js 22+, 6 dependencias ESM de producción y un puente Python 3 escrito 100% con librería estándar.
- **Aislamiento en 3 capas:** `bubblewrap` en Arch Linux (sin montar `$HOME`), Termux sin `termux-setup-storage` en Android, `node --permission` confinado a `runtime/` y `TempSandbox` efímero para `ffmpeg`/`yt-dlp`.
- **IA con rol de Mei (*Teselia*), memoria y acciones:** conversa vía Gemini Web (Flash y Pro) por loopback (`127.0.0.1:8085`), recuerda modismos y datos del grupo en SQLite con filtro anti *prompt-injection* y puede ejecutar comandos del bot desde lenguaje natural.
- **Medios y gacha sin fugas a disco:** stickers WebP 1:1 con audio nativo, descargas de TikTok/X/YouTube/Instagram con validación anti-SSRF y cartas anime en tiempo real desde **AniList GraphQL** (imágenes en RAM + marco visual `ffmpeg` por rareza).

> **Qué NO es Mei-Bot:** no es un servicio multi-usuario en la nube ni está pensado para tu cuenta principal de WhatsApp. Úsalo siempre en una **cuenta secundaria** dedicada.

---

## Inicio rápido

### 1. Requisitos previos

| Entorno | Dependencias |
| --- | --- |
| **Arch Linux** | `sudo pacman -S nodejs npm ffmpeg yt-dlp bubblewrap python` *(Node >= 22.12)* |
| **Termux (F-Droid)** | Instala Termux desde **F-Droid** (no Play Store) y **no ejecutes** `termux-setup-storage` |

### 2. Clonar e instalar

```bash
# Arch Linux
git clone https://github.com/KazuSynth/Mei-Bot.git
cd Mei-Bot
npm ci --ignore-scripts
```

```bash
# Termux (F-Droid)
git clone https://github.com/KazuSynth/Mei-Bot.git
cd Mei-Bot
bash scripts/setup-termux.sh
```

### 3. Configurar Gemini Web (`.env`)

Crea `.env` en la raíz (ignorado por Git; plantilla en [`.env.example`](./.env.example)) con las cookies de tu cuenta secundaria en `gemini.google.com`, conservando el punto final `.` de `__Secure-1PSID`:

```bash
cat <<'EOF' > .env
GEMINI_COOKIE_1PSID="g.a000...0076."
GEMINI_COOKIE_1PSIDTS="sidts-..."
MEI_GEMINI_WEB_URL=http://127.0.0.1:8085
EOF
chmod 600 .env
```

### 4. Arrancar en modo aislado

```bash
# Arch Linux (bubblewrap + node --permission + puente Python automático)
./scripts/start-arch-sandbox.sh

# Termux (termux-wake-lock + node --permission + puente Python automático)
bash scripts/start-termux.sh
```

En el **primer arranque** el asistente te pedirá una única vez:
1. Tu **número de WhatsApp administrador** (sin `+`) para `.admin`.
2. Una clave opcional de `.start` para chats privados *(por defecto usa códigos OTP de 1 uso en terminal)*.
3. El número secundario si prefieres vincular con **Pairing Code** de 8 dígitos *(déjalo vacío para escanear QR)*.

Al conectar, envía `.start` en el chat o grupo que quieras autorizar y confirma el código OTP que aparece en tu terminal.

---

## Arquitectura y aislamiento

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Diagrama de arquitectura local de Mei-Bot mostrando el flujo desde WhatsApp hacia el núcleo aislado con bubblewrap o Termux, node --permission, node:sqlite y TempSandbox, conectado a Gemini Web Bridge, AniList GraphQL y FFmpeg/yt-dlp">
</p>

- **Contención de archivos:** el proceso Node corre con `--permission` (escritura restringida a `runtime/`); en Arch Linux `bubblewrap` oculta `$HOME` y en Android no se otorga permiso de almacenamiento a Termux.
- **Subprocesos endurecidos:** `ffmpeg`, `ffprobe` y `yt-dlp` corren siempre con `execFile(..., { shell: false })`, timeouts estrictos y borrado garantizado vía `TempSandbox`.
- **Anti-SSRF y bóveda local:** todas las URLs externas pasan por validación DNS/allowlist en [`src/security/url-validator.ts`](./src/security/url-validator.ts); los secretos locales viven en `runtime/vault.enc.json` (`0600`, AES-256-GCM + `scrypt`).

Detalle completo del modelo de amenazas (STRIDE + OWASP LLM Top 10) en [`SECURITY.md`](./SECURITY.md).

---

## Cómo se usa en un grupo

Cada participante se registra una sola vez con su username único antes de usar comandos o hablar con Mei:

```text
Usuario:  .user kazu
Mei:      Listo, kazu registrado.

Usuario:  @Mei tírame un .r y recuérdame en 15m cuando recargue
Mei:      (agenda el recordatorio, consulta AniList en RAM, enmarca las 3 cartas por rareza y las envía al grupo)

Usuario:  .c          (respondiendo a la carta que quieres reclamar)
Usuario:  .daily      (reclama tu misión diaria de 500 a 10,000 monedas)
```

---

## Comandos

### IA, stickers y descargas

| Comando | Qué hace |
| --- | --- |
| `.user <username>` | Registra o actualiza tu username único (una palabra, sin espacios) vinculado a tu número. |
| `@Mei` o responder a Mei *(grupos)* | Charla con memoria del grupo y capacidad de ejecutar acciones del bot (cartas, recordatorios, descargas, stickers). |
| `.chat` · `.newchat` · `.endchat` *(privado)* | Inicia, reinicia desde cero o pausa la conversación continua en chat privado. |
| `.s` | Convierte imagen, GIF o video (máx. 30 s) en sticker WebP **1:1 recortado al centro** (`Mei ✨ • Teselia`). |
| `.sa` | Crea un **sticker nativo con audio** (máx. 30 s) desde un video o combinando imagen/sticker + nota de voz. |
| `.tk <url>` · `.x <url>` · `.yt <url>` · `.ig <url>` | Descarga videos públicos de TikTok, X/Twitter, YouTube e Instagram (anti-SSRF, máx. 35 MB, sin playlists ni directos). |
| `.help` · `.status` · `.start` · `.stop` | Menú de ayuda, estado del bot y autorización o desconexión del chat. |

### Automatización y recordatorios

| Comando | Qué hace |
| --- | --- |
| `.recordar <tiempo> <mensaje>` | Programa un aviso puntual en el chat (hasta **30 días**, máx. **8** activos por usuario). |
| `.recordatorios` | Lista o cancela tus recordatorios pendientes. |
| `.auto tiradas` · `.auto cd` · `.auto cada <tiempo> <texto>` · `.auto parar` | Configura avisos de recarga de cartas, auto-tiradas o bucles periódicos (máx. **8** activos por usuario). |
| `.reglas` *(admin)* | Gestiona reglas automáticas de moderación en el grupo (hasta **50** reglas activas por grupo). |

### Cartas anime (AniList)

Disponible **exclusivamente en grupos autorizados**: cada grupo tiene colección, monedas y cooldowns independientes, las cartas **no se repiten dentro del grupo** y se entregan con **marco visual por rareza** (`ffmpeg`) y estrellas (`★☆☆☆☆`–`★★★★★`).

| Comando | Regla / comportamiento |
| --- | --- |
| `.r` | Lanza **3 cartas únicas** del grupo con probabilidad ponderada (**recarga cada 15 min**, expiran en **30 min**). |
| `.c` *(respondiendo a la carta)* | Reclamo gratis (**1 cada 15 min**; los primeros **2 min** son exclusivos de quien tiró `.r`). |
| `.cpay` *(respondiendo a la carta)* | Reclama **sin cooldown** por **500 monedas** *(todos inician con **1,000 🪙** en cada grupo)*. |
| `.daily` | Misión diaria con recompensa ponderada de **500 a 10,000 monedas** (reinicio diario **5:00 AM VET / UTC-4**). |
| `.cd` / `.cooldown` | Muestra tiradas disponibles, tiempos de recarga de `.r` y `.c`, y saldo actual. |
| `.inv` / `.coleccion` `[rareza] [página]` | Inventario paginado con desglose por rareza (`comun`, `raro`, `epico`, `legendario`, `mitico`). |
| `.card <nº>` | Muestra la ficha completa e imagen enmarcada de tu carta. |
| `.anime <nombre>` · `.manga <nombre>` · `.juego <nombre>` | Consulta personajes en AniList, su rareza y **quién los tiene en el grupo o si están libres**. |
| `.vender <nº>` | Vende la carta al bot por su valor base en monedas. |
| `.vender <nº> @user <precio>` · `.comprar` | Venta P2P (incluye `@Mei`) a precio libre de **hasta 3x** el valor base. Expira en 60 s. |
| `.trade @user <tu_nº> <su_nº>` · `.aceptar` | Intercambio atómico en SQLite entre dos jugadores del grupo (incluye `@Mei`). Expira en 60 s. |

<details>
<summary><strong>Tabla de rarezas, probabilidades y valores (AniList)</strong></summary>

| Rareza | Estrellas | Puntuación comunitaria (AniList) | Probabilidad aprox. | Valor base | Tope venta P2P (`≤ 3x`) |
| --- | --- | --- | ---: | ---: | ---: |
| ⚪ **Común** | `★☆☆☆☆` | `< 500` | 30% | 50 🪙 | 150 🪙 |
| 🔵 **Raro** | `★★☆☆☆` | `500 – 1,799` | 35% | 150 🪙 | 450 🪙 |
| 🟣 **Épico** | `★★★☆☆` | `1,800 – 4,999` | 23% | 400 🪙 | 1,200 🪙 |
| 🟡 **Legendario** | `★★★★☆` | `5,000 – 13,999` | 9% | 1,000 🪙 | 3,000 🪙 |
| 🔴 **Mítico** | `★★★★★` | `14,000+` *(y `>= 9,000` favoritos)* | 3% | 2,500 🪙 | 7,500 🪙 |

</details>

<details>
<summary><strong>Comandos de administración y moderación de grupos</strong></summary>

| Comando | Permiso | Descripción |
| --- | --- | --- |
| `.admin` | Admin | Panel con chats autorizados/bloqueados, estado global de IA y lista de admins. |
| `.ls` / `.admin ls` | Admin | Lista numerada de usuarios registrados. |
| `.admin borraruser <nº\|user\|tel>` | Admin | Elimina el registro de un usuario. |
| `.ban <@user\|user\|nº\|tel> <tiempo>` | Admin | Banea del bot por tiempo flexible (`30s` a `30d`: ej. `15m`, `2h`, `1d`). |
| `.unban <@user\|user\|nº\|tel>` | Admin | Levanta un baneo temporal antes de tiempo. |
| `.kick <@user>` · `.add <tel>` | Admin | Expulsa o agrega participantes en grupos donde el bot es admin (protege al admin principal). |
| `.admin quitar <nº\|tel\|@mención>` | Admin | Revoca permisos y bloquea `.start` *(si es un grupo, Mei sale automáticamente)*. |
| `.admin permitir <B#\|tel>` | Admin | Restaura el permiso para volver a usar `.start`. |
| `.iaoff` / `.iaon` | Admin | Pausa o reactiva la IA globalmente (stickers, descargas y cartas siguen activos). |
| `.nocd [on\|off]` / `.admin nocd` | Admin | Activa o desactiva el modo sin enfriamiento en cartas para pruebas. |
| `.admin add` / `.admin quitaradmin` | **Admin principal** | Delega o retira permisos de administrador a otro número. |

En grupos autorizados Mei también envía mensajes automáticos de bienvenida y despedida con la foto de perfil de quien entra o sale.

</details>

---

## IA, memoria y acciones autónomas

- **Puente local sin dependencias:** [`scripts/gemini_web_bridge.py`](./scripts/gemini_web_bridge.py) escucha solo en `127.0.0.1:8085` con autenticación por token `X-Mei-Bridge-Token` por arranque, soporta **Gemini Flash y Pro Web** con timeouts diferenciados y rota cookies en segundo plano sin bloquear chats.
- **Memoria local por grupo:** [`src/services/group-memory.ts`](./src/services/group-memory.ts) guarda expresiones frecuentes y datos mencionados por cada usuario en SQLite, filtrando patrones de *prompt-injection* antes de incluirlos en el contexto.
- **Acciones del bot desde chat natural:** [`src/services/mei-actions.ts`](./src/services/mei-actions.ts) permite que Mei ejecute comandos reales (cartas, recordatorios, `.auto`, descargas, stickers y moderación respetando permisos) cuando se lo piden en conversación, además de participar de forma orgánica en las tiradas del grupo (se pausa al instante con `.iaoff`).

---

## Actualizar y verificar

Tus datos locales (`runtime/` y `.env`) están excluidos de Git. Para actualizar en Arch Linux o Termux sin perder tu colección ni tu sesión:

```bash
git pull --ff-only
npm ci --ignore-scripts   # solo si cambió package-lock.json
```

Verificación local del proyecto:

```bash
npm run typecheck       # TypeScript estricto (tsc --noEmit)
npm run build           # Compilación ESM a dist/
npm test                # 74 pruebas en 14 suites (seguridad, gacha, automatización y FFmpeg)
npm run audit:security  # Auditoría de dependencias de producción
```

- **Servicio persistente en Arch Linux:** plantilla endurecida de `systemd --user` en [`scripts/mei-bot.service`](./scripts/mei-bot.service).
- **Estado y licencia:** proyecto personal en **mantenimiento activo** (`v1.0.0`), sin licencia open-source formal por ahora (todos los derechos reservados). Para detalles de seguridad y amenazas, consulta [`SECURITY.md`](./SECURITY.md).
