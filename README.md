<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Mei-Bot — Bot local y aislado de WhatsApp para Arch Linux y Termux con rol de Mei (Teselia), IA persistente por Gemini Web con memoria de grupo, stickers con audio nativo, descargas y cartas anime por AniList">
</p>

<p align="center">
  <strong>Bot local de WhatsApp para cuenta secundaria</strong> · Corre en <strong>Arch Linux</strong> (<code>bubblewrap</code>) y <strong>Android / Termux F-Droid</strong> sin tocar tus archivos personales, sin compilar C++/Rust y sin servidores externos.
</p>

<p align="center">
  <a href="#inicio-rápido">Inicio rápido</a> ·
  <a href="#comandos">Comandos</a> ·
  <a href="#cartas-anime-anilist">Cartas anime</a> ·
  <a href="#ia-persistente-y-memoria-de-grupo">IA y memoria</a> ·
  <a href="./SECURITY.md">Seguridad</a>
</p>

---

## ¿Qué resuelve Mei-Bot?

La mayoría de bots de WhatsApp en Node.js piden permisos amplios sobre el disco, dependen de binarios pesados (`sharp`, Chromium, `better-sqlite3` que fallan en Termux ARM64) o queman cuotas de APIs de pago.

**Mei-Bot** corre en tu propio teléfono o laptop usando **Node.js 22+ (`node:sqlite` + `--permission`)** y **Python 3 estándar (0 dependencias `pip`)**:

- **Aislamiento real en 3 capas:** `bubblewrap` en Arch Linux (sin montar `$HOME`), Termux sin `termux-setup-storage` en Android, `node --permission` confinado a `runtime/` y `TempSandbox` efímero para `ffmpeg`/`yt-dlp`.
- **IA con voz natural y memoria por grupo:** habla como **Mei** (*Pokémon Negro 2 / Blanco 2*, Teselia) a través de un puente loopback local (`127.0.0.1:8085`) hacia Gemini Web en modo Flash con Keep-Alive (~15 MB de RAM), aprendiendo en SQLite los modismos y datos de cada grupo con filtro anti *prompt-injection*.
- **Stickers nativos con audio y descargas sin fugas:** WebP 1:1 recortado al centro (`ffmpeg`), stickers con sonido de hasta 30 s y descargas de TikTok, X/Twitter, YouTube e Instagram protegidas contra SSRF.
- **Minijuego de cartas coleccionables por grupo:** catálogo actualizado en tiempo real con **AniList GraphQL** (sin API key), imágenes descargadas solo en RAM (`Buffer`), cartas únicas por grupo, economía P2P e intercambios atómicos en SQLite.

> **Qué NO es Mei-Bot:** no está pensado como servicio multi-usuario en la nube ni para cuentas principales de WhatsApp. Úsalo siempre en una **cuenta secundaria** dedicada.

---

## Arquitectura

<p align="center">
  <img src="./assets/readme/architecture.svg" width="100%" alt="Diagrama de arquitectura de Mei-Bot mostrando el flujo desde WhatsApp hacia el núcleo aislado con bubblewrap o Termux, node --permission, node:sqlite y TempSandbox, conectado al puente loopback de Gemini Web, AniList GraphQL y FFmpeg/yt-dlp">
</p>

---

## Inicio rápido

### 1. Requisitos previos

| Entorno | Dependencias |
| --- | --- |
| **Arch Linux** | `sudo pacman -S nodejs npm ffmpeg yt-dlp bubblewrap python` *(Node >= 22.12)* |
| **Termux (F-Droid)** | Instala Termux desde **F-Droid** (no Play Store) y **no ejecutes** `termux-setup-storage` |

### 2. Clonar e instalar

En **Arch Linux**:

```bash
git clone https://github.com/KazuSynth/Mei-Bot.git
cd Mei-Bot
npm ci --ignore-scripts
```

En **Termux (F-Droid)**:

```bash
git clone https://github.com/KazuSynth/Mei-Bot.git
cd Mei-Bot
bash scripts/setup-termux.sh
```

### 3. Configurar la IA (`.env`)

Crea tu `.env` en la raíz del proyecto (ignorado por Git) con las cookies de tu cuenta secundaria en `gemini.google.com` *(asegúrate de conservar el punto final `.` en `__Secure-1PSID`)*:

```bash
cat <<'EOF' > .env
GEMINI_COOKIE_1PSID="g.a000...0076."
GEMINI_COOKIE_1PSIDTS="sidts-..."
MEI_GEMINI_WEB_URL=http://127.0.0.1:8085
EOF
chmod 600 .env
```

### 4. Arrancar aislado

```bash
# En Arch Linux (bubblewrap + node --permission + puente Python automático)
./scripts/start-arch-sandbox.sh

# En Termux (termux-wake-lock + node --permission + puente Python automático)
bash scripts/start-termux.sh
```

En el **primer arranque** solo te pedirá una vez (sin contraseña de inicio en arranques posteriores):
1. Tu **número de WhatsApp administrador** (sin `+`) para usar `.admin`.
2. Una clave opcional de `.start` para chats privados *(por defecto usa códigos OTP de 1 uso en terminal)*.
3. El número secundario si prefieres vincular con **Pairing Code** de 8 dígitos *(déjalo vacío para escanear QR)*.

Una vez conectado, envía `.start` en el chat o grupo que quieras autorizar y confirma el código OTP que aparece en tu terminal.

---

## Comandos

> Todos los usuarios deben registrarse una sola vez con **`.user <username>`** (una palabra, sin espacios) ligado a su número de WhatsApp antes de usar comandos o hablar con la IA.

### Stickers, descargas e IA

| Comando | Qué hace |
| --- | --- |
| `.user <username>` | Registra o actualiza tu username único (sin espacios) vinculado a tu número. |
| `.s` | Convierte imagen, GIF o video (máx. 30 s) en sticker WebP **1:1 recortado al centro** (`Mei ✨ • Teselia`). |
| `.sa` | Crea un **sticker nativo con audio** (máx. 30 s) desde un video con sonido o combinando imagen/sticker + nota de voz en 1 o 2 pasos. |
| `.tk <url>` · `.x <url>` · `.yt <url>` · `.ig <url>` | Descarga videos públicos de TikTok, X/Twitter, YouTube y Reels de Instagram (anti-SSRF, máx. 35 MB, sin playlists ni directos). |
| `@Mei` o responder a Mei *(grupos)* | Charla persistente con memoria del grupo: distingue a cada usuario por su username registrado. |
| `.chat` · `.newchat` · `.endchat` *(privado)* | Inicia, reinicia desde cero o pausa la charla continua en chat privado. |
| `.help` · `.status` · `.start` · `.stop` | Menú de Mei (con foto de perfil), estado del bot y autorización/desconexión del chat. |

### Cartas anime (AniList)

El minijuego funciona **exclusivamente dentro de grupos autorizados**: cada grupo tiene su propia colección, monedas y enfriamientos, y **las cartas no se repiten dentro del mismo grupo**.

| Comando | Regla / comportamiento |
| --- | --- |
| `.r` | Lanza tus **3 cartas únicas** del grupo de una sola vez con probabilidad ponderada (**recarga cada 15 min**). Expiran en **30 min**. |
| `.c` *(respondiendo a la carta)* | Reclama gratis (**1 cada 15 min**; los primeros **2 min** son exclusivos de quien tiró `.r`). |
| `.cpay` *(respondiendo a la carta)* | Reclama **sin cooldown** pagando **500 monedas** *(todos arrancan con **1,000 🪙** iniciales en cada grupo)*. |
| `.cd` / `.cooldown` | Muestra tus tiradas disponibles, tiempo de recarga de `.r` y `.c`, y monedas en este grupo. |
| `.anime <nombre>` · `.manga <nombre>` | Busca una obra en AniList (por nombre, idioma o apodo) y muestra sus personajes con rareza y **quién los tiene en el grupo o si están libres**. También puedes preguntárselo a Mei mencionándola. |
| `.inv` / `.coleccion` `[rareza]` | Lista tus cartas numeradas del grupo y tu saldo (filtro opcional: `comun`, `raro`, `epico`, `legendario`, `mitico`). |
| `.card <nº>` | Muestra la foto y ficha completa de tu carta. |
| `.vender <nº>` | Vende la carta al bot por su valor base en monedas. |
| `.vender <nº> @user <precio>` · `.comprar` | Ofrece tu carta a otro jugador (o a `@Mei`) a precio libre de **hasta 3x** (`≤ 3x`) el valor base. Expira en 60 s. |
| `.trade @user <tu_nº> <su_nº>` · `.aceptar` | Intercambio atómico de cartas entre dos jugadores del grupo (incluye `@Mei`, que decide con criterio propio). Expira en 60 s. |

<details>
<summary><strong>Tabla de rarezas, probabilidades y valores (ranking real de comunidad AniList)</strong></summary>

| Rareza | Puntuación comunitaria (AniList) | Probabilidad aprox. | Valor base | Tope venta P2P (`≤ 3x`) |
| --- | --- | ---: | ---: | ---: |
| ⚪ **Común** | `< 600` | 30% | 50 🪙 | 150 🪙 |
| 🔵 **Raro** | `600 – 1,799` | 35% | 150 🪙 | 450 🪙 |
| 🟣 **Épico** | `1,800 – 4,999` | 23% | 400 🪙 | 1,200 🪙 |
| 🟡 **Legendario** | `5,000 – 13,999` | 9% | 1,000 🪙 | 3,000 🪙 |
| 🔴 **Mítico** | `14,000+` *(Top ~70 global)* | 3% | 2,500 🪙 | 7,500 🪙 |

</details>

### Administración y grupos

| Comando | Permiso | Descripción |
| --- | --- | --- |
| `.admin` | Admin | Panel con chats autorizados/bloqueados, estado global de IA y lista de admins. |
| `.ls` / `.admin ls` | Admin | Lista numerada de usuarios registrados. |
| `.admin borraruser <nº\|user\|tel>` | Admin | Elimina el registro de un usuario. |
| `.ban <@user\|user\|nº\|tel> <tiempo>` | Admin | Banea a un usuario del bot por tiempo flexible (`15m`, `2h`, `1d`, etc.). |
| `.unban <@user\|user\|nº\|tel>` | Admin | Quita el baneo temporal antes de tiempo. |
| `.admin quitar <nº\|tel\|@mención>` | Admin | Revoca permisos y bloquea `.start` *(si es un grupo, Mei se sale automáticamente)*. |
| `.admin permitir <B#\|tel>` | Admin | Devuelve el permiso para volver a usar `.start`. |
| `.iaoff` / `.iaon` | Admin | Pausa o reactiva la IA globalmente (stickers, descargas y cartas siguen activos). |
| `.nocd [on\|off]` / `.admin nocd` | Admin | Activa o desactiva el modo sin enfriamiento en cartas (`.r` y `.c` ilimitados para pruebas). |
| `.admin add` / `.admin quitaradmin` | **Admin principal** | Delega o retira permisos de administrador a otro número. |

Además, en los grupos autorizados Mei envía automáticamente mensajes de **bienvenida y despedida** con la foto de perfil de quien entra o sale.

---

## IA persistente y memoria de grupo

- **Puente local sin dependencias:** [`scripts/gemini_web_bridge.py`](./scripts/gemini_web_bridge.py) escucha solo en `127.0.0.1:8085` autenticado con token `X-Mei-Bridge-Token` generado en cada arranque, mantiene sesión HTTPS *keep-alive* hacia Gemini Flash y rota cookies automáticamente en segundo plano.
- **Aprendizaje local por grupo:** [`src/services/group-memory.ts`](./src/services/group-memory.ts) registra expresiones frecuentes (`group_style_memory`) y datos básicos mencionados por cada miembro (`user_memory_facts`) directamente en SQLite, descartando patrones de *prompt-injection* antes de inyectarlos al contexto.
- **Conciencia del bot y juego autónomo humano:** Mei conoce sus propios comandos y participa en el juego de cartas como un miembro más del grupo (puede tirar `.r`, reclamar `.c`, mostrar su `.inv`/`.cd` o aceptar `.trade @Mei` cuando se lo pides en chat), y en grupos activos juega sola en intervalos aleatorios humanos (entre 15 min y 3 h, nunca mecánicamente cada 15 min; se pausa al instante con `.iaoff`).

---

## Actualizar sin perder tus datos

Tus usuarios, cartas, monedas, memoria de grupo, sesión de WhatsApp y `.env` viven en `runtime/` y `.env` (excluidos de Git). Para actualizar en Termux o Arch sin perder nada:

```bash
git pull --ff-only
```

Si cambió alguna dependencia de Node.js, ejecuta `npm ci --ignore-scripts` antes de volver a arrancar.

---

## Verificación y seguridad

```bash
npm run typecheck       # TypeScript estricto (tsc --noEmit)
npm run build           # Compilación a dist/
npm test                # 46 pruebas unitarias, seguridad, gacha e integración FFmpeg
npm run audit:security  # Auditoría de vulnerabilidades en dependencias de producción
```

Consulta [`SECURITY.md`](./SECURITY.md) para el modelo de amenazas (STRIDE + OWASP Top 10 / LLM Top 10) y [`scripts/mei-bot.service`](./scripts/mei-bot.service) si deseas ejecutar Mei-Bot como servicio endurecido de `systemd --user` en Arch Linux.
