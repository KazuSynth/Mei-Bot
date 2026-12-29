# Mei-Bot — Equipo de Agentes y Reglas de Orquestación

Este proyecto usa un equipo reducido y especializado diseñado para **Google AI Pro** (balanceando calidad real de ingeniería con consumo responsable de cuota) bajo el modelo de la skill `team-agent-orchestration`.

---

## 1. Roster del Equipo y Enrutamiento de Modelos (Google AI Pro)

> **Principio de cuota:** En **Google AI Pro** tienes acceso a **Gemini Neon**, **Gemini Carbon** y **Gemini Helium** con cuota compartida. Reserva **Neon** para decisiones de arquitectura, seguridad y revisión crítica; usa **Helium** para implementación rápida, tests y exploración.

| Rol | ID | Modelo Base | Escalado (solo si hace falta) | Alcance (Scope) | Restricciones |
| --- | --- | --- | --- | --- | --- |
| **Coordinador / Arquitecto** | `coordinator` | `Gemini Neon (Medium)` | `Gemini Neon (High)` en rediseños grandes o bugs crónicos | `AGENTS.md`, `.agents/kanban.json`, `src/index.ts`, `src/config/*`, integración y *merge gates* | No delega tareas triviales; único responsable de integrar cambios y cerrar tarjetas |
| **Implementador Core & IA** | `core-dev` | `Gemini Helium (High)` | `Gemini Neon (Medium)` en concurrencia compleja o migraciones en `src/db/database.ts` | `src/bot/*`, `src/services/*`, `src/db/*`, `src/utils/*`, `scripts/gemini_web_bridge.py` | No debilita controles en `src/security/*` ni edita scripts de sandbox sin revisión de `sec-reviewer` |
| **Guardián de Seguridad & Sandbox** | `sec-reviewer` | `Gemini Neon (Medium)` | `Gemini Neon (High)` en auditorías de vulnerabilidades o cambios a `bubblewrap`/`vault` | `src/security/*`, `scripts/start-*.sh`, `scripts/setup-*.sh`, `SECURITY.md`, revisión de diffs de seguridad | No agrega features de negocio; tiene poder de bloqueo (*veto*) si falla un control de seguridad |
| **QA, Tests & Explorador** | `qa-scout` | `Gemini Helium (Medium)` *(lectura/mapeo en `Gemini Helium (Low)`)* | `Gemini Helium (High)` en tests complejos de integración o concurrencia | `test/*.test.ts`, `README.md`, ejecución de `typecheck`, `test`, `build` y `audit:security` | No altera lógica de producción sin aprobación del `coordinator` |

---

## 2. Reglas de Uso de Cuota (Margen Saludable)

1. **Escalera de activación (no sobre-orquestar):**
   - **Cambio simple** (1–2 archivos, < 30 líneas, sin impacto en seguridad): **1 agente** (`Gemini Helium (High)` o el agente actual). Sin subagentes.
   - **Feature o bug multi-módulo**: **2 agentes** (`core-dev` + `qa-scout`).
   - **Cambios en red/URLs, subprocesos (`ffmpeg`/`yt-dlp`), auth/bóveda, SQLite crítico, sandbox o prompts de Mei**: **3–4 agentes** (pasa obligatoriamente por `sec-reviewer`).
2. **Límite de concurrencia:** Máximo **2 subagentes en paralelo** (3 solo si editan archivos 100% disjuntos en workspaces aislados `branch`/`share`).
3. **Contexto acotado:** Cada subagente recibe solo los archivos y requisitos de su tarjeta; nunca el historial completo sin filtrar.
4. **Sin `Carbon` ni `Neon High` por defecto:** Solo se activan cuando un problema se atasca tras un intento fallido o implica arquitectura/seguridad de alto impacto.

---

## 3. Orden Obligatorio de Trabajo (Agent Kanban)

El estado compartido vive en `.agents/kanban.json` con columnas: `backlog` → `ready` → `running` → `review` → `blocked` → `merged` → `archived`.

1. **Definir (`backlog` → `ready`):** `coordinator` crea la tarjeta con `owner`, `scope` (archivos exactos), `acceptance` y `merge_gate`.
2. **Explorar (opcional):** Si el cambio cruza varios módulos, `qa-scout` (`Helium Low`) mapea archivos y contratos primero.
3. **Implementar (`ready` → `running`):** `core-dev` (`Helium High`) ejecuta únicamente dentro de su `scope` y deja notas de *handoff* con archivos tocados y decisiones.
4. **Verificar en secuencia (`running` → `review`):**
   - **Gate 1 — Calidad y Tests (`qa-scout`):**
     ```bash
     npm run typecheck && npm test && npm run build
     ```
   - **Gate 2 — Seguridad (`sec-reviewer` en `Neon Medium`):** obligatorio si se tocaron `src/security/*`, `scripts/*`, `src/db/*`, `package.json`, subprocesos externos, URLs o prompts de Gemini (`src/services/mei-persona.ts`, `gemini-*.ts`, `group-memory.ts`). Incluye `npm run audit:security` si hubo cambios de dependencias.
5. **Integrar (`review` → `merged`):** `coordinator` verifica evidencia real (sin "vibes"), integra y actualiza `.agents/kanban.json` y `ESTADO.md`.

---

## 4. Invariantes Técnicas de Mei-Bot (No Negociables)

- **Portabilidad Arch Linux + Termux ARM64:** Node.js `>= 22.12.0` ESM (`"type": "module"`), TypeScript estricto, **0 dependencias nativas C++/Rust** (nada de `sharp`, `better-sqlite3`, Chromium).
- **Puente Python limpio:** `scripts/gemini_web_bridge.py` usa **solo librería estándar de Python 3** (0 paquetes `pip`).
- **Aislamiento y subprocesos:** Nunca `shell: true` ni interpolación en comandos; siempre `execFile(..., { shell: false })`, timeouts estrictos y archivos temporales vía `TempSandbox`.
- **Anti-SSRF y validación:** Toda URL externa pasa por `src/security/url-validator.ts`.
- **SQLite seguro:** Todas las consultas en `node:sqlite` (`src/db/database.ts`) deben ser parametrizadas.
- **Secretos protegidos:** Jamás leer, imprimir ni exponer `.env`, `runtime/vault.enc.json`, `runtime/wa-auth/` ni cookies en logs o prompts del LLM.
- **Cadena de suministro:** Mantener `ignore-scripts=true` en `.npmrc`.
