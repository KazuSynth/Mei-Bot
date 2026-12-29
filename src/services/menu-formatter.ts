/**
 * Unified visual formatter for all Mei-Bot menus and panels.
 * Designed to match `src/services/card-formatter.ts` (double Unicode header boxes,
 * crisp 22-char mobile-safe dividers, Unicode bold section headers, and `▸` bullets).
 */

const MENU_DIVIDER = '──────────────────────';

function buildMenuHeaderBox(icon: string, titleBold: string, subtitle?: string): string[] {
  const lines = [`╔══ ${icon} ${titleBold} ══╗`];
  if (subtitle) {
    lines.push(`✦ ${subtitle}`);
  }
  lines.push('╚══════════════════════╝');
  return lines;
}

function sectionHeader(icon: string, labelBold: string): string {
  return `${icon} *${labelBold}*`;
}

export function formatHelpMenu(): string {
  return [
    ...buildMenuHeaderBox('✨', '𝗠𝗘𝗜-𝗕𝗢𝗧 · 𝗧𝗘𝗦𝗘𝗟𝗜𝗔', '*¡Hola! Soy Mei, desde Teselia*'),
    '_Pídeme cosas hablando normal con `@Mei` o usa estos comandos:_',
    '',
    sectionHeader('🎨', '𝗦𝗧𝗜𝗖𝗞𝗘𝗥𝗦'),
    '▸ `.s` — Sticker 1:1 _(foto, GIF o video ≤30 s)_',
    '▸ `.sa` — Sticker con sonido _(video/audio ≤30 s)_',
    MENU_DIVIDER,
    sectionHeader('💬', '𝗖𝗛𝗔𝗥𝗟𝗔 𝗘 𝗜𝗔'),
    '▸ `.user <nombre>` — Registro único _(1 palabra, sin espacios)_',
    '▸ `.chat` · `.newchat` · `.endchat` — Chat en privado',
    '▸ *Grupos:* mencióname con `@` o respóndeme',
    MENU_DIVIDER,
    sectionHeader('🎬', '𝗗𝗘𝗦𝗖𝗔𝗥𝗚𝗔𝗥 𝗩𝗜𝗗𝗘𝗢𝗦'),
    '▸ `.tk <link>` — TikTok',
    '▸ `.x <link>` — X / Twitter',
    '▸ `.yt <link>` — YouTube y Shorts',
    '▸ `.ig <link>` — Instagram _(Reels y videos)_',
    MENU_DIVIDER,
    sectionHeader('🃏', '𝗖𝗔𝗥𝗧𝗔𝗦 𝗚𝗔𝗖𝗛𝗔 (𝗚𝗥𝗨𝗣𝗢𝗦)'),
    '▸ `.r` — Lanza 3 cartas únicas _(recarga 15 min · expira 30 min)_',
    '▸ `.c` — Reclamar respondiendo a la foto _(15 min · 2 min prot.)_',
    '▸ `.cpay` — Reclamar sin CD por *500 🪙* _(1,000 iniciales)_',
    '▸ `.daily` — Misión diaria _(*500 – 10,000 🪙* · 5:00 AM VET)_',
    '▸ `.cd` — Ver recarga de `.r`, `.c`, `.daily` y monedas',
    '▸ `.inv` `[rareza]` — Tu colección y saldo del grupo',
    '▸ `.card <nº>` — Ver foto y ficha completa',
    '▸ `.anime` · `.manga` · `.juego <nombre>` — Buscar personajes',
    '▸ `.vender <nº>` — Vender al bot por valor base',
    '▸ `.vender <nº> @user <precio>` · `.comprar` — Venta P2P _(máx. 3x)_',
    '▸ `.trade @user <tu_nº> <su_nº>` · `.aceptar` — Intercambio',
    MENU_DIVIDER,
    sectionHeader('⏰', '𝗔𝗨𝗧𝗢𝗠𝗔𝗧𝗜𝗭𝗔𝗖𝗜𝗢́𝗡 𝗬 𝗔𝗩𝗜𝗦𝗢𝗦'),
    '▸ `.recordar cd` · `.recordar <tiempo> <texto>` — Aviso único',
    '▸ `.recordatorios` `[borrar <id>]` — Ver o cancelar avisos',
    '▸ `.auto` · `.autos` — Bucles, auto-tiradas y vigilante CD',
    MENU_DIVIDER,
    sectionHeader('⚙️', '𝗦𝗜𝗦𝗧𝗘𝗠𝗔 𝗬 𝗔𝗗𝗠𝗜𝗡'),
    '▸ `.start` · `.stop` · `.status` · `.admin`',
    '▸ *Moderación:* `.kick` · `.add` · `.ban` · `.unban` · `.reglas`',
  ].join('\n');
}

export function formatWelcomeMenu(mentionTag: string, groupName: string): string {
  return [
    ...buildMenuHeaderBox('✨', '𝗕𝗜𝗘𝗡𝗩𝗘𝗡𝗜𝗗𝗔', `*¡Hola @${mentionTag}!*`),
    `¡Qué gusto verte por *${groupName}*! Soy Mei, recién llegada desde Teselia. Ponte cómod@ y pásala genial por aquí. ⚡`,
  ].join('\n');
}

export function formatFarewellMenu(mentionTag: string, groupName: string): string {
  return [
    ...buildMenuHeaderBox('👋', '𝗛𝗔𝗦𝗧𝗔 𝗣𝗥𝗢𝗡𝗧𝗢', `*¡Nos vemos pronto, @${mentionTag}!*`),
    `Te vamos a extrañar en *${groupName}*. ¡Que tengas un gran viaje! ✨`,
  ].join('\n');
}

export interface FormatStatusMenuParams {
  readonly uptimeHours: number;
  readonly uptimeMins: number;
  readonly memoryMb: number;
  readonly authorizedCount: number;
  readonly blockedCount: number;
  readonly aiEnabled: boolean;
  readonly activeModelName: string;
  readonly chatActive: boolean;
  readonly ffmpegAvailable: boolean;
  readonly ytDlpAvailable: boolean;
}

export function formatStatusMenu(params: FormatStatusMenuParams): string {
  return [
    ...buildMenuHeaderBox('⚡', '𝗘𝗦𝗧𝗔𝗗𝗢 𝗗𝗘 𝗠𝗘𝗜'),
    `▸ ⏱️ *En línea:* ${params.uptimeHours}h ${params.uptimeMins}m`,
    `▸ 💾 *Memoria:* ~${params.memoryMb} MB`,
    `▸ 💬 *Chats:* ${params.authorizedCount} activos · ${params.blockedCount} bloqueados`,
    MENU_DIVIDER,
    `▸ 🤖 *IA global:* ${params.aiEnabled ? 'Activa ✅' : 'Pausada ⏸️'}`,
    `▸ 🧠 *Motor IA:* ${params.activeModelName}`,
    `▸ 💭 *Charla continua:* ${params.chatActive ? 'Activa 💬' : 'En pausa 💤'}`,
    MENU_DIVIDER,
    `▸ 🛠️ *FFmpeg:* ${params.ffmpegAvailable ? 'Listo ✅' : 'Falta ❌'} · *yt-dlp:* ${params.ytDlpAvailable ? 'Listo ✅' : 'Falta ⚠️'}`,
  ].join('\n');
}

export interface FormatAdminMenuParams {
  readonly aiEnabled: boolean;
  readonly noCdMode: boolean;
  readonly activeModelName: string;
  readonly authorizedLines: readonly string[];
  readonly blockedLines: readonly string[];
  readonly principalAdmins: readonly string[];
  readonly secondaryAdmins: readonly string[];
  readonly registeredUsersCount: number;
}

export function formatAdminMenu(params: FormatAdminMenuParams): string {
  const principalLabel =
    params.principalAdmins.length > 0
      ? params.principalAdmins.map((a) => `+${a}`).join(', ')
      : 'cuenta del bot';
  const secondaryLabel =
    params.secondaryAdmins.length > 0
      ? params.secondaryAdmins.map((a) => `+${a}`).join(', ')
      : 'ninguno';

  return [
    ...buildMenuHeaderBox('🛡️', '𝗣𝗔𝗡𝗘𝗟 𝗔𝗗𝗠𝗜𝗡', '*Panel Admin — Mei*'),
    `▸ 🤖 *IA global:* ${params.aiEnabled ? 'Activa ✅' : 'Pausada ⏸️ (`.iaon`)'}`,
    `▸ ⚡ *Sin CD (test):* ${params.noCdMode ? 'Activado ✅ (`.nocd off`)' : 'Desactivado ❌ (`.nocd on`)'}`,
    `▸ 🧠 *Motor IA:* ${params.activeModelName}`,
    MENU_DIVIDER,
    sectionHeader('✅', '𝗖𝗛𝗔𝗧𝗦 𝗔𝗨𝗧𝗢𝗥𝗜𝗭𝗔𝗗𝗢𝗦'),
    ...(params.authorizedLines.length > 0 ? params.authorizedLines : ['  _(ninguno activo)_']),
    '',
    sectionHeader('🚫', '𝗕𝗟𝗢𝗤𝗨𝗘𝗔𝗗𝗢𝗦'),
    ...(params.blockedLines.length > 0 ? params.blockedLines : ['  _(ninguno bloqueado)_']),
    MENU_DIVIDER,
    `▸ 👑 *Principal:* ${principalLabel}`,
    `▸ 🛡️ *Admins:* ${secondaryLabel}`,
    `▸ 👥 *Usuarios registrados:* ${params.registeredUsersCount}`,
    MENU_DIVIDER,
    sectionHeader('📌', '𝗔𝗖𝗖𝗜𝗢𝗡𝗘𝗦 𝗥𝗔́𝗣𝗜𝗗𝗔𝗦'),
    '▸ `.ls` — Listar usuarios registrados y baneos',
    '▸ `.admin borraruser <nº|user|tel>` — Eliminar registro',
    '▸ `.ban <objetivo> <tiempo>` — Banear (`15m`, `2h`, `1d`)',
    '▸ `.unban <objetivo>` — Quitar baneo temporal',
    '▸ `.iaoff` / `.iaon` — Pausar o reactivar IA global',
    '▸ `.nocd [on|off]` — Modo sin cooldown en cartas',
    '▸ `.admin quitar <nº|tel|@>` — Revocar chat y salir si es grupo',
    '▸ `.admin permitir <B#|tel>` — Desbloquear `.start`',
    '▸ `.admin add` / `quitaradmin <tel|@>` — Gestionar admins _(principal)_',
  ].join('\n');
}

export interface FormatUsersListMenuParams {
  readonly totalUsers: number;
  readonly userLines: readonly string[];
  readonly orphanBanLines: readonly string[];
}

export function formatUsersListMenu(params: FormatUsersListMenuParams): string {
  return [
    ...buildMenuHeaderBox('👥', '𝗨𝗦𝗨𝗔𝗥𝗜𝗢𝗦', `*Usuarios registrados (${params.totalUsers})*`),
    ...(params.userLines.length > 0 ? params.userLines : ['  _(ninguno registrado todavía)_']),
    ...(params.orphanBanLines.length > 0
      ? ['', sectionHeader('🚫', '𝗢𝗧𝗥𝗢𝗦 𝗕𝗔𝗡𝗘𝗢𝗦 𝗔𝗖𝗧𝗜𝗩𝗢𝗦'), ...params.orphanBanLines]
      : []),
    MENU_DIVIDER,
    sectionHeader('📌', '𝗔𝗖𝗖𝗜𝗢𝗡𝗘𝗦'),
    '▸ `.admin borraruser <nº|user|tel>` — Borrar registro y permiso IA',
    '▸ `.ban <objetivo> <tiempo>` — Banear del bot (`15m`, `2h`, `1d`)',
    '▸ `.unban <objetivo>` — Quitar baneo temporal',
  ].join('\n');
}

export interface FormatCooldownMenuParams {
  readonly username: string;
  readonly rollStatus: string;
  readonly claimStatus: string;
  readonly dailyStatus: string;
  readonly coins: number;
}

export function formatCooldownMenu(params: FormatCooldownMenuParams): string {
  return [
    ...buildMenuHeaderBox('⏱️', '𝗘𝗡𝗙𝗥𝗜𝗔𝗠𝗜𝗘𝗡𝗧𝗢', `*${params.username} · este grupo*`),
    `▸ ${params.rollStatus}`,
    `▸ ${params.claimStatus}`,
    `▸ ${params.dailyStatus}`,
    MENU_DIVIDER,
    `🪙 *Monedas aquí:* ${params.coins.toLocaleString('en-US')}`,
  ].join('\n');
}

export interface FormatRulesMenuParams {
  readonly ruleLines: readonly string[];
}

export function formatRulesMenu(params: FormatRulesMenuParams): string {
  return [
    ...buildMenuHeaderBox('📜', '𝗥𝗘𝗚𝗟𝗔𝗦 𝗔𝗨𝗧𝗢𝗠𝗔́𝗧𝗜𝗖𝗔𝗦', `*Activas: ${params.ruleLines.length}*`),
    ...(params.ruleLines.length > 0
      ? params.ruleLines.map((line) => `▸ ${line}`)
      : ['  _(ninguna regla configurada todavía)_']),
    MENU_DIVIDER,
    sectionHeader('📌', '𝗖𝗢́𝗠𝗢 𝗖𝗥𝗘𝗔𝗥 𝗥𝗘𝗚𝗟𝗔𝗦'),
    '▸ `.regla limite .yt 3 1d ban 1h` _(+ `@user` opcional)_',
    '▸ `.regla insultos ban 30m` _(o `kick`)_',
    '▸ `.regla palabra "spam" ban 1h`',
    '▸ `.regla borrar <id>`',
  ].join('\n');
}

export interface FormatRemindersMenuParams {
  readonly username: string;
  readonly items: ReadonlyArray<{ id: number; inDuration: string; message: string }>;
}

export function formatRemindersMenu(params: FormatRemindersMenuParams): string {
  if (params.items.length === 0) {
    return [
      ...buildMenuHeaderBox('⏰', '𝗥𝗘𝗖𝗢𝗥𝗗𝗔𝗧𝗢𝗥𝗜𝗢𝗦', `*${params.username}*`),
      '_(No tienes recordatorios pendientes.)_',
      MENU_DIVIDER,
      '▸ `.recordar cd` — Aviso cuando cargue tu CD',
      '▸ `.recordar 15m mensaje` — Aviso en el tiempo elegido',
    ].join('\n');
  }

  return [
    ...buildMenuHeaderBox('⏰', '𝗥𝗘𝗖𝗢𝗥𝗗𝗔𝗧𝗢𝗥𝗜𝗢𝗦', `*${params.username} · ${params.items.length} pendiente(s)*`),
    ...params.items.map((r) => `▸ *#${r.id}* _(en ${r.inDuration})_ — ${r.message}`),
    MENU_DIVIDER,
    '▸ Cancelar: `.recordatorios borrar <id>`',
  ].join('\n');
}

export interface FormatAutomationsMenuParams {
  readonly automationLines: readonly string[];
}

export function formatAutomationsMenu(params: FormatAutomationsMenuParams): string {
  return [
    ...buildMenuHeaderBox('🔁', '𝗔𝗨𝗧𝗢𝗠𝗔𝗧𝗜𝗭𝗔𝗖𝗜𝗢𝗡𝗘𝗦', `*Activas: ${params.automationLines.length}*`),
    ...(params.automationLines.length > 0
      ? params.automationLines.map((line) => `▸ ${line}`)
      : ['  _(ninguna activa todavía)_']),
    MENU_DIVIDER,
    sectionHeader('📌', '𝗘𝗝𝗘𝗠𝗣𝗟𝗢𝗦 𝗥𝗔́𝗣𝗜𝗗𝗢𝗦'),
    '▸ `.auto tiradas [dur] [reclamar]` _(ej. `7d reclamar`)_',
    '▸ `.auto cd [duración]` — Aviso automático al cargar CD',
    '▸ `.auto cada <int> [dur] <texto>` _(ej. `2h tomar agua`)_',
    '▸ `.auto cmd r 2m remind_cd all` — Tras cada `.r`',
    '▸ `.auto cmd c 0 run_command inv` — Tras cada `.c`',
    '▸ `.auto parar` · `.auto borrar <id>`',
  ].join('\n');
}

export interface FormatSeriesSearchMenuParams {
  readonly typeIcon: string;
  readonly typeBold: string;
  readonly titleLine: string;
  readonly totalSummary: string;
  readonly freeCount: number;
  readonly ownedCount: number;
  readonly characterLines: readonly string[];
}

export function formatSeriesSearchMenu(params: FormatSeriesSearchMenuParams): string {
  return [
    ...buildMenuHeaderBox(params.typeIcon, params.typeBold, params.titleLine),
    `🃏 *Mostrando:* ${params.totalSummary}`,
    `🟢 *Libres:* ${params.freeCount} · 🔒 *Reclamados aquí:* ${params.ownedCount}`,
    MENU_DIVIDER,
    ...params.characterLines,
  ].join('\n');
}
