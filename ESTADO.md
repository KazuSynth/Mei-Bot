# Estado del Proyecto — Mei-Bot

> **Última actualización:** 2026-12-28 21:07 VET  
> **Rama activa:** `main` (`origin/main` en `2987c52`)  
> **Verificación PC (Arch):** `npm run typecheck` ✔ · `npm test` ✔ *(74/74 tests en 14 suites)* · `npm run build` ✔ · `py_compile` ✔  
> **Verificación Teléfono (Termux ARM64 · `M2010J19SG`):** sincronizado en `~/Mei-Bot-new` · `py_compile` ✔ · `stability-trade-auto-cards.test.ts` *(12/12, incl. `ffmpeg` framing)* ✔

---

## 1. Cambios recientes en el workspace (pendientes de commit)

- **Despliegue en Termux (`~/Mei-Bot-new` vía ADB):**
  - Sincronizados `src/`, `scripts/`, `test/`, `AGENTS.md`, `.agents/kanban.json` y `ESTADO.md` preservando `.env`, `runtime/`, `wa-auth/` y `node_modules/`.
  - Validado directo en ARM64 (`py_compile` y 12/12 tests de regresión, incluido enmarcado real de cartas con `ffmpeg`).
- **`MEI-001` — Estabilidad de Gemini Web Bridge y respuestas completas (`scripts/gemini_web_bridge.py`, `src/services/gemini-web-adapter.ts`, `src/services/mei-persona.ts`):**
  - Timeouts diferenciados en el puente Python (`65s` para `StreamGenerate`, `20s` para `/app`, `10s` para `RotateCookies`) y `110s` en Node con reintento único en errores transitorios de socket.
  - Parser `wrb.fr` protegido contra sobrescritura por frames parciales/vacíos y manejo explícito de `IncompleteRead` con reintento limpio.
  - `RotateCookies` ejecutado fuera de `self.lock` para no congelar chats, cooldown inteligente para Gemini Pro (sin castigo de 30m por timeouts de red), logs más limpios con redactado estricto de secretos (`_SECRET_SNIPPET_RE`) y recorte de texto largo en límite de oración/palabra.
- **`MEI-002` — Corrección de trades, tareas automáticas y acciones IA (`src/bot/message-router.ts`, `src/services/mei-actions.ts`, `src/services/automation-service.ts`):**
  - Corregido `resolveTradeTargetPhone` para que mencionar a `@Mei` no secuestre el nombre de otro usuario hacia `MEI_BOT_PLAYER_ID`; soporte de `partner` propio (`yo`/`me`) en `mei_trade` y resolución previa de destinatario en `user_trade` y `user_sell_p2p`.
  - Agregados los subcomandos faltantes en `.auto`: `.auto tiradas`, `.auto cd`, `.auto cada` y `.auto parar`, corregidos los textos de límites (`8` recordatorios/bucles, `30 días`), limpieza de etiquetas `[[ACTION:...` truncadas, fallbacks deterministas (`cancel_autos`, `list_autos`, `user_accept`, `auto_periodic`) y aviso al usuario cuando falla una acción IA.
- **`MEI-003` — Rediseño visual de cartas (`src/services/card-formatter.ts`, `src/bot/message-router.ts`, `src/services/automation-service.ts`, `src/index.ts`):**
  - Nuevo `card-formatter.ts` con encabezados estilizados por rareza, estrellas (`★☆☆☆☆`–`★★★★★`), desglose por rareza en `.inv`, formato renovado para `.r`, `.card`, `.trade` y auto-tiradas, y enmarcado doble de color en la imagen vía `ffmpeg` (`pad`, sin fuentes externas, con `TempSandbox` y fallback automático).
- **Pruebas de regresión (`test/stability-trade-auto-cards.test.ts`):** +12 tests nuevos (74/74 pasando) + revisión de seguridad Gate 2 aprobada.
- **Equipo de agentes y orquestación (Google AI Pro):**
  - Creado [AGENTS.md](./AGENTS.md) con el roster de 4 roles (`coordinator`, `core-dev`, `sec-reviewer`, `qa-scout`), enrutamiento entre **Gemini Neon** y **Gemini Helium**, escalera de activación para cuidar cuota, orden Kanban e invariantes técnicas de Mei-Bot.
  - Creado [.agents/kanban.json](./.agents/kanban.json) como tablero Agent Kanban listo para rastrear tarjetas, dueños, alcance y *merge gates*.
- **Documentación:**
  - Agregado `docs/Mei-Bot-Arquitectura-y-Funcionamiento.pdf`.
  - Creado este archivo `ESTADO.md` para registrar la evolución y últimos cambios del proyecto.

---

## 2. Últimos cambios integrados (Git)

### `2987c52` — 2026-12-28
**`feat: full AI bot control, proactive loops/rules, .kick/.add, .daily (5AM VET), Gemini Pro Web & paginated inventories`** *(15 archivos, +4845 / -128 líneas)*
- **Control total del bot por IA (`src/services/mei-actions.ts`, `src/services/mei-persona.ts`, `src/bot/message-router.ts`):** Mei puede ejecutar acciones del bot (stickers, descargas, comandos de cartas, moderación admin y búsqueda) y mantener respuestas seguras.
- **Automatización proactiva y recordatorios (`src/services/automation-service.ts`, `src/db/database.ts`):** Reglas creadas por admin (p. ej. auto-ban por exceso de `.yt` o insultos), recordatorios de cooldown/personalizados (`.recordar`) y bucles persistentes.
- **Moderación de grupos (`src/bot/whatsapp-client.ts`, `src/bot/command-parser.ts`):** Nuevos comandos `.kick` y `.add` con protección al admin principal.
- **Economía y cartas (`src/services/gacha-service.ts`):** Misión diaria `.daily` (500–10,000 monedas, reinicio 5:00 AM VET / UTC-4) e inventarios paginados.
- **Puente Gemini Web (`scripts/gemini_web_bridge.py`, `src/services/gemini-service.ts`):** Soporte para Gemini Pro Web y rotación de sesiones obsoletas.
- **Pruebas (`test/automation-and-group-mod.test.ts` y suites relacionadas):** Cobertura ampliada con +713 líneas nuevas de pruebas.

### Commits anteriores recientes
- **`2f4b07b`** *(2026-12-27)* — Ajustes de personalidad/conocimiento de Mei (`Mei nerd`).
- **`00e3386`** *(2026-12-23)* — Nuevas cartas (`new cart`).
- **`262bef7`** *(2026-12-22)* — Actualización del `README.md`.
- **`f12a327`** *(2026-12-22)* — Mejoras de IA y memoria (`ia inteligente`).

---

## 3. Convención de actualización

Al cerrar cada tarjeta en `.agents/kanban.json` (paso `review` → `merged` en [AGENTS.md](./AGENTS.md)), actualizar este archivo con:
1. Fecha y resultado de `npm run typecheck && npm test && npm run build`.
2. Resumen breve de los cambios integrados y archivos clave tocados.
3. Bloqueos o pendientes activos (si existen).
