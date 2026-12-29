/**
 * Strict allowlist parser & fallback intent resolver for Mei AI actions (OWASP LLM05 / LLM06).
 * - Normal users can trigger any safe user/bot/card/media/reminder/automation action in natural language.
 * - Admin actions (`admin_*`) are ALWAYS re-verified in code against `auth.isAdmin(...)`
 *   (and principal-only actions against `auth.isPrincipalAdmin(...)`) before execution.
 */

export type MeiAiAction =
  | { type: 'roll' }
  | { type: 'play' }
  | { type: 'claim' }
  | { type: 'cpay' }
  | { type: 'cooldown' }
  | { type: 'inventory' }
  | { type: 'card'; slot: number }
  | { type: 'sell'; slot: number }
  | { type: 'mei_trade'; partner: string; meiCard: string; theirCard: string }
  | { type: 'accept' }
  | { type: 'sticker' }
  | { type: 'sticker_audio' }
  | { type: 'download_video'; url: string }
  | { type: 'user_roll' }
  | { type: 'user_claim'; target?: string }
  | { type: 'user_cpay'; target?: string }
  | { type: 'user_daily' }
  | { type: 'user_cd' }
  | { type: 'user_inv'; rarity?: string }
  | { type: 'user_card'; target: string }
  | { type: 'user_sell'; target: string }
  | { type: 'user_sell_p2p'; cardTarget: string; buyer: string; price: number }
  | { type: 'user_trade'; partner: string; myCard: string; theirCard: string }
  | { type: 'user_accept' }
  | { type: 'auto_roll_loop'; duration: string; claimBest: boolean }
  | { type: 'auto_cd_watcher'; duration: string }
  | { type: 'auto_periodic'; interval: string; duration: string; message: string }
  | {
      type: 'auto_on_cmd';
      command: string;
      delay: string;
      effect: 'remind_cd' | 'remind_custom' | 'run_command' | 'reply_text';
      payload: string;
      scope: 'self' | 'all';
    }
  | {
      type: 'auto_on_keyword';
      keyword: string;
      delay: string;
      effect: 'remind_cd' | 'remind_custom' | 'run_command' | 'reply_text';
      payload: string;
      scope: 'self' | 'all';
    }
  | { type: 'list_autos' }
  | { type: 'del_auto'; id: number }
  | { type: 'cancel_autos' }
  | { type: 'help' }
  | { type: 'status' }
  | { type: 'search_anime'; query: string }
  | { type: 'search_manga'; query: string }
  | { type: 'search_game'; query: string }
  | { type: 'remind_cd'; scope: 'all' | 'roll' | 'claim' }
  | { type: 'remind_custom'; duration: string; message: string }
  | { type: 'list_reminders' }
  | { type: 'del_reminder'; id: number }
  | { type: 'admin_ban'; target: string; duration: string }
  | { type: 'admin_unban'; target: string }
  | { type: 'admin_kick'; target: string }
  | { type: 'admin_add'; target: string }
  | {
      type: 'admin_rule_cmd';
      command: string;
      count: number;
      window: string;
      action: 'ban' | 'kick';
      duration: string;
      target: string;
    }
  | { type: 'admin_rule_insult'; action: 'ban' | 'kick'; duration: string; target: string }
  | { type: 'admin_rule_keyword'; keyword: string; action: 'ban' | 'kick'; duration: string }
  | { type: 'admin_list_rules' }
  | { type: 'admin_del_rule'; id: number }
  | { type: 'admin_deluser'; target: string }
  | { type: 'admin_nocd'; enabled: boolean }
  | { type: 'admin_ls' }
  | { type: 'admin_iaoff' }
  | { type: 'admin_iaon' }
  | { type: 'admin_revoke_chat' }
  | { type: 'admin_add_admin'; target: string }
  | { type: 'admin_del_admin'; target: string }
  | { type: 'admin_unblock'; target: string };

export interface ParsedMeiAiReply {
  text: string;
  actions: MeiAiAction[];
}

export function isAdminAiAction(action: MeiAiAction): boolean {
  return action.type.startsWith('admin_');
}

const MAX_ACTIONS_PER_TURN = 2;
// Accepts [[ACTION:OP:PARAM]], [ACTION:OP:PARAM], and optional surrounding backticks
const ACTION_TAG_REGEX = /`*\[\[\s*ACTION\s*:\s*([A-Z0-9_]+)(?:\s*:\s*([^\]]+?))?\s*\]\]`*|`*\[ACTION\s*:\s*([A-Z0-9_]+)(?:\s*:\s*([^\]]+?))?\s*\]`*/gi;

const CARD_OR_GAME_TOPIC_REGEX =
  /\b(cartas?|gacha|tiradas?|tirar|tira|ruleta|reclama\w*|claim|cpay|daily|diari[oa]|misi[oó]n|cd|cooldown|enfriamiento|inventario|coleccion|colección|monedas?|vender|vende\w*|comprar|compra\w*|trade\w*|cambi\w*|intercambi\w*|mitic[oa]s?|mític[oa]s?|legendari[oa]s?|epic[oa]s?|épic[oa]s?|rar[oa]s?|comun|común|anime|manga|personajes?|serie|anilist|honkai|star\s*rail|hsr|genshin|wuthering|wuwa|zenless|zzz|blue\s*archive|fgo|fate|uma\s*musume|juega|jugar|juegues|comandos?|menu|menú|ayuda|help|status|estado|ram|uptime|recuerd\w*|recordat\w*|avis\w*|notific\w*|sticker\w*|descarg\w*|baja\w*|video|tiktok|youtube|instagram|reel|twitter|bucle\w*|rutina\w*|automat\w*|cada\s+(?:vez\s+)?que)\b|\.(r|c|cpay|daily|diaria|mision|cd|inv|card|vender|comprar|trade|aceptar|anime|manga|juego|gacha|buscar|recordar|recordatorios|reglas?|auto|autos|kick|add|s|sa|tk|yt|ig|x)\b/i;

const ADMIN_ORDER_TOPIC_REGEX =
  /\b(ban\w*|desban\w*|unban|kick\w*|sac[ao]\w*|expuls\w*|a[ñn]ad\w*|agreg\w*|met[ea]\w*\s+al\s+grupo|regla\w*|orden\w*|insult\w*|sancion\w*|mute\w*|silenci\w*|borra\w*\s*(?:el\s*)?user|elimina\w*\s*(?:el\s*)?user|nocd|sin\s*cd|lista\s*de\s*usuarios|usuarios\s*registrados|iaoff|iaon|apaga\w*\s*(?:la\s*)?ia|prende\w*\s*(?:la\s*)?ia|salte\s*del\s*grupo|sal\s*del\s*grupo|quita\w*\s*permisos|dale\s*admin|quita\w*\s*admin)\b/i;

export function isCardOrBotTopic(prompt: string): boolean {
  return CARD_OR_GAME_TOPIC_REGEX.test(prompt);
}

export function isAdminOrderTopic(prompt: string): boolean {
  return ADMIN_ORDER_TOPIC_REGEX.test(prompt);
}

function sanitizeActionParam(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

export function parseMeiAiActions(rawReply: string): ParsedMeiAiReply {
  const actions: MeiAiAction[] = [];
  const seen = new Set<string>();

  for (const match of rawReply.matchAll(ACTION_TAG_REGEX)) {
    if (actions.length >= MAX_ACTIONS_PER_TURN) {
      break;
    }
    const op = (match[1] ?? match[3] ?? '').trim().toUpperCase();
    const rawParam = sanitizeActionParam(match[2] ?? match[4] ?? '');
    const slot = /^\d{1,4}$/.test(rawParam) ? Number.parseInt(rawParam, 10) : 0;

    let parsed: MeiAiAction | null = null;
    switch (op) {
      case 'ROLL':
        parsed = { type: 'roll' };
        break;
      case 'PLAY':
      case 'ROLL_ALL':
        parsed = { type: 'play' };
        break;
      case 'CLAIM':
        parsed = { type: 'claim' };
        break;
      case 'CPAY':
        parsed = { type: 'cpay' };
        break;
      case 'COOLDOWN':
      case 'CD':
        parsed = { type: 'cooldown' };
        break;
      case 'INVENTORY':
      case 'INV':
        parsed = { type: 'inventory' };
        break;
      case 'CARD':
        if (Number.isInteger(slot) && slot >= 1 && slot <= 500) {
          parsed = { type: 'card', slot };
        }
        break;
      case 'SELL':
        if (Number.isInteger(slot) && slot >= 1 && slot <= 500) {
          parsed = { type: 'sell', slot };
        }
        break;
      case 'MEI_TRADE':
      case 'TRADE': {
        // Format: partner|meiCard|theirCard
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const partner = parts[0] ?? '';
        const meiCard = parts[1] ?? '';
        const theirCard = parts[2] ?? '';
        if (partner && meiCard && theirCard) {
          parsed = { type: 'mei_trade', partner, meiCard, theirCard };
        }
        break;
      }
      case 'ACCEPT':
      case 'BUY':
        parsed = { type: 'accept' };
        break;
      case 'STICKER':
      case 'MAKE_STICKER':
        parsed = { type: 'sticker' };
        break;
      case 'STICKER_AUDIO':
      case 'SOUND_STICKER':
        parsed = { type: 'sticker_audio' };
        break;
      case 'DOWNLOAD_VIDEO':
      case 'VIDEO':
        parsed = { type: 'download_video', url: rawParam || 'auto' };
        break;
      case 'USER_ROLL':
        parsed = { type: 'user_roll' };
        break;
      case 'USER_CLAIM':
        parsed = rawParam ? { type: 'user_claim', target: rawParam } : { type: 'user_claim' };
        break;
      case 'USER_CPAY':
        parsed = rawParam ? { type: 'user_cpay', target: rawParam } : { type: 'user_cpay' };
        break;
      case 'USER_DAILY':
      case 'DAILY':
        parsed = { type: 'user_daily' };
        break;
      case 'USER_CD':
        parsed = { type: 'user_cd' };
        break;
      case 'USER_INV':
        parsed = { type: 'user_inv', rarity: rawParam || undefined };
        break;
      case 'USER_CARD':
        if (rawParam) {
          parsed = { type: 'user_card', target: rawParam };
        }
        break;
      case 'USER_SELL':
        if (rawParam) {
          parsed = { type: 'user_sell', target: rawParam };
        }
        break;
      case 'USER_SELL_P2P': {
        // Format: cardTarget|buyer|price
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const cardTarget = parts[0] ?? '';
        const buyer = parts[1] ?? '';
        const price = Number.parseInt((parts[2] ?? '').replace(/[^\d]/g, ''), 10);
        if (cardTarget && buyer && Number.isInteger(price) && price >= 1) {
          parsed = { type: 'user_sell_p2p', cardTarget, buyer, price };
        }
        break;
      }
      case 'USER_TRADE': {
        // Format: partner|myCard|theirCard
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const partner = parts[0] ?? '';
        const myCard = parts[1] ?? '';
        const theirCard = parts[2] ?? '';
        if (partner && myCard && theirCard) {
          parsed = { type: 'user_trade', partner, myCard, theirCard };
        }
        break;
      }
      case 'USER_ACCEPT':
      case 'USER_BUY':
        parsed = { type: 'user_accept' };
        break;
      case 'AUTO_ROLL_LOOP':
      case 'AUTO_ROLL': {
        // Format: duration|claimMode (e.g. 7d|claim or 7d|roll or siempre)
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const duration = parts[0] || '7d';
        const claimMode = (parts[1] ?? '').toLowerCase();
        const claimBest = claimMode === 'claim' || claimMode === 'reclamar' || claimMode === 'si' || claimMode === 'true';
        parsed = { type: 'auto_roll_loop', duration, claimBest };
        break;
      }
      case 'AUTO_CD_WATCHER':
      case 'CD_WATCHER': {
        parsed = { type: 'auto_cd_watcher', duration: rawParam || 'siempre' };
        break;
      }
      case 'AUTO_PERIODIC': {
        // Format: interval|duration|message
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const interval = parts[0] ?? '';
        const duration = parts[1] || 'siempre';
        const message = parts.slice(2).join(' ').trim();
        if (interval && message) {
          parsed = { type: 'auto_periodic', interval, duration, message };
        }
        break;
      }
      case 'AUTO_ON_CMD': {
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const command = (parts[0] ?? '').replace(/^\.+/, '').toLowerCase();
        const delay = parts[1] || '0';
        const effectRaw = (parts[2] ?? '').toLowerCase();
        const effect =
          effectRaw === 'remind_cd' ||
          effectRaw === 'remind_custom' ||
          effectRaw === 'run_command' ||
          effectRaw === 'reply_text'
            ? effectRaw
            : null;
        const payload = parts[3] ?? '';
        const scopeRaw = (parts[4] ?? 'self').toLowerCase();
        const scope: 'self' | 'all' =
          scopeRaw === 'all' || scopeRaw === 'todos' || scopeRaw === '*' ? 'all' : 'self';
        if (command && effect) {
          parsed = { type: 'auto_on_cmd', command, delay, effect, payload, scope };
        }
        break;
      }
      case 'AUTO_ON_KEYWORD': {
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const keyword = parts[0] ?? '';
        const delay = parts[1] || '0';
        const effectRaw = (parts[2] ?? '').toLowerCase();
        const effect =
          effectRaw === 'remind_cd' ||
          effectRaw === 'remind_custom' ||
          effectRaw === 'run_command' ||
          effectRaw === 'reply_text'
            ? effectRaw
            : null;
        const payload = parts[3] ?? '';
        const scopeRaw = (parts[4] ?? 'self').toLowerCase();
        const scope: 'self' | 'all' =
          scopeRaw === 'all' || scopeRaw === 'todos' || scopeRaw === '*' ? 'all' : 'self';
        if (keyword.length >= 2 && effect) {
          parsed = { type: 'auto_on_keyword', keyword, delay, effect, payload, scope };
        }
        break;
      }
      case 'LIST_AUTOS':
        parsed = { type: 'list_autos' };
        break;
      case 'DEL_AUTO':
        if (Number.isInteger(slot) && slot >= 1) {
          parsed = { type: 'del_auto', id: slot };
        }
        break;
      case 'CANCEL_AUTOS':
      case 'STOP_AUTOS':
        parsed = { type: 'cancel_autos' };
        break;
      case 'HELP':
      case 'MENU':
        parsed = { type: 'help' };
        break;
      case 'STATUS':
        parsed = { type: 'status' };
        break;
      case 'SEARCH_ANIME':
      case 'ANIME':
      case 'BUSCAR':
        if (rawParam.length >= 2) {
          parsed = { type: 'search_anime', query: rawParam };
        }
        break;
      case 'SEARCH_MANGA':
      case 'MANGA':
        if (rawParam.length >= 2) {
          parsed = { type: 'search_manga', query: rawParam };
        }
        break;
      case 'SEARCH_GAME':
      case 'JUEGO':
      case 'GACHA':
        if (rawParam.length >= 2) {
          parsed = { type: 'search_game', query: rawParam };
        }
        break;
      case 'REMIND_CD': {
        const low = rawParam.toLowerCase();
        const scope: 'all' | 'roll' | 'claim' =
          low === 'roll' || low === 'r' || low === 'tiradas'
            ? 'roll'
            : low === 'claim' || low === 'c' || low === 'reclamo'
              ? 'claim'
              : 'all';
        parsed = { type: 'remind_cd', scope };
        break;
      }
      case 'REMIND_CUSTOM':
      case 'REMIND': {
        const sepIdx = rawParam.indexOf('|');
        if (sepIdx > 0) {
          const duration = sanitizeActionParam(rawParam.slice(0, sepIdx));
          const message = sanitizeActionParam(rawParam.slice(sepIdx + 1));
          if (duration && message) {
            parsed = { type: 'remind_custom', duration, message };
          }
        }
        break;
      }
      case 'LIST_REMINDERS':
        parsed = { type: 'list_reminders' };
        break;
      case 'DEL_REMINDER':
        if (Number.isInteger(slot) && slot >= 1) {
          parsed = { type: 'del_reminder', id: slot };
        }
        break;
      case 'ADMIN_BAN': {
        let target = '';
        let duration = '';
        const pipeIdx = rawParam.indexOf('|');
        if (pipeIdx > 0) {
          target = sanitizeActionParam(rawParam.slice(0, pipeIdx));
          duration = sanitizeActionParam(rawParam.slice(pipeIdx + 1));
        } else {
          const colonIdx = rawParam.lastIndexOf(':');
          if (colonIdx > 0 && !rawParam.slice(colonIdx + 1).includes('@')) {
            const beforeColon = sanitizeActionParam(rawParam.slice(0, colonIdx));
            const afterColon = sanitizeActionParam(rawParam.slice(colonIdx + 1));
            if (beforeColon && afterColon) {
              target = beforeColon;
              duration = afterColon;
            }
          }
          if (!target || !duration) {
            const wsMatch = /^(.+?)\s+(\d+\s*[a-z]+)$/i.exec(rawParam);
            if (wsMatch) {
              target = sanitizeActionParam(wsMatch[1] ?? '');
              duration = sanitizeActionParam(wsMatch[2] ?? '');
            }
          }
        }
        if (target && duration) {
          parsed = { type: 'admin_ban', target, duration };
        }
        break;
      }
      case 'ADMIN_UNBAN':
        if (rawParam) {
          parsed = { type: 'admin_unban', target: rawParam };
        }
        break;
      case 'ADMIN_KICK':
        if (rawParam) {
          parsed = { type: 'admin_kick', target: rawParam };
        }
        break;
      case 'ADMIN_ADD':
        if (rawParam) {
          parsed = { type: 'admin_add', target: rawParam };
        }
        break;
      case 'ADMIN_RULE_CMD': {
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const command = (parts[0] ?? '').replace(/^\.+/, '').toLowerCase();
        const count = Number.parseInt(parts[1] ?? '0', 10);
        const window = parts[2] ?? '1d';
        const actionRaw = (parts[3] ?? 'ban').toLowerCase();
        const action: 'ban' | 'kick' = actionRaw === 'kick' || actionRaw === 'sacar' ? 'kick' : 'ban';
        const duration = parts[4] || '30m';
        const target = parts[5] || '*';
        if (command && Number.isInteger(count) && count >= 1 && window) {
          parsed = { type: 'admin_rule_cmd', command, count, window, action, duration, target };
        }
        break;
      }
      case 'ADMIN_RULE_INSULT': {
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const actionRaw = (parts[0] ?? 'ban').toLowerCase();
        const action: 'ban' | 'kick' = actionRaw === 'kick' || actionRaw === 'sacar' ? 'kick' : 'ban';
        const duration = parts[1] || '30m';
        const target = parts[2] || '*';
        parsed = { type: 'admin_rule_insult', action, duration, target };
        break;
      }
      case 'ADMIN_RULE_KEYWORD': {
        const parts = rawParam.split('|').map((p) => sanitizeActionParam(p));
        const keyword = parts[0] ?? '';
        const actionRaw = (parts[1] ?? 'ban').toLowerCase();
        const action: 'ban' | 'kick' = actionRaw === 'kick' || actionRaw === 'sacar' ? 'kick' : 'ban';
        const duration = parts[2] || '30m';
        if (keyword.length >= 2) {
          parsed = { type: 'admin_rule_keyword', keyword, action, duration };
        }
        break;
      }
      case 'ADMIN_LIST_RULES':
        parsed = { type: 'admin_list_rules' };
        break;
      case 'ADMIN_DEL_RULE':
        if (Number.isInteger(slot) && slot >= 1) {
          parsed = { type: 'admin_del_rule', id: slot };
        }
        break;
      case 'ADMIN_DELUSER':
        if (rawParam) {
          parsed = { type: 'admin_deluser', target: rawParam };
        }
        break;
      case 'ADMIN_NOCD': {
        const low = rawParam.toLowerCase();
        if (['on', '1', 'true', 'si', 'activar'].includes(low)) {
          parsed = { type: 'admin_nocd', enabled: true };
        } else if (['off', '0', 'false', 'no', 'desactivar'].includes(low)) {
          parsed = { type: 'admin_nocd', enabled: false };
        }
        break;
      }
      case 'ADMIN_LS':
        parsed = { type: 'admin_ls' };
        break;
      case 'ADMIN_IAOFF':
        parsed = { type: 'admin_iaoff' };
        break;
      case 'ADMIN_IAON':
        parsed = { type: 'admin_iaon' };
        break;
      case 'ADMIN_REVOKE_CHAT':
        parsed = { type: 'admin_revoke_chat' };
        break;
      case 'ADMIN_ADD_ADMIN':
        if (rawParam) {
          parsed = { type: 'admin_add_admin', target: rawParam };
        }
        break;
      case 'ADMIN_DEL_ADMIN':
        if (rawParam) {
          parsed = { type: 'admin_del_admin', target: rawParam };
        }
        break;
      case 'ADMIN_UNBLOCK':
        if (rawParam) {
          parsed = { type: 'admin_unblock', target: rawParam };
        }
        break;
      default:
        parsed = null;
        break;
    }

    if (parsed) {
      const dedupeKey = JSON.stringify(parsed);
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        actions.push(parsed);
      }
    }
  }

  const cleanText = rawReply
    .replace(ACTION_TAG_REGEX, '')
    .replace(/`*\[{1,2}\s*ACTION(?:\s*:[^\]]*|\s*)$/i, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: cleanText,
    actions,
  };
}

/**
 * Deterministic safety-net intent parser: if the user unambiguously asked Mei to perform
 * a concrete action (sticker with media, video URL download, auto-roll loop, persistent CD watcher,
 * or post-.r reminder) AND the LLM forgot to append the `[[ACTION:...]]` tag, attaches it safely.
 */
export function inferFallbackActionsFromPrompt(params: {
  prompt: string;
  hasMedia: boolean;
  extractedUrl: string | null;
}): MeiAiAction[] {
  const norm = params.prompt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  // 1) Sticker request with media available
  if (params.hasMedia && /\bsticker\b/.test(norm)) {
    const withAudio = /\b(audio|sonido|voz|\.sa)\b/.test(norm);
    return [withAudio ? { type: 'sticker_audio' } : { type: 'sticker' }];
  }

  // 2) Video download request with supported social URL
  if (
    params.extractedUrl &&
    /\b(descarg\w*|baja\w*|pasa\w*|trae\w*|video|tiktok|reel|youtube|short)\b/.test(norm)
  ) {
    return [{ type: 'download_video', url: params.extractedUrl }];
  }

  // 2b) Cancel active automations / auto-rolls ("para/deten/cancela/apaga mis autos / auto-tiradas / automatizaciones / bucles")
  if (
    /\b(para\w*|deten\w*|cancela\w*|apaga\w*|desactiva\w*)\b/.test(norm) &&
    /\b(mis\s+)?(autos?|auto[\s-]?tiradas?|automatizaciones|bucles?)\b/.test(norm)
  ) {
    return [{ type: 'cancel_autos' }];
  }

  // 2c) List active automations ("muestra/ver/lista mis autos / automatizaciones / bucles")
  if (
    /\b(muestr\w*|enseñ\w*|ensen\w*|ver|lista\w*|dime|cuales)\b/.test(norm) &&
    /\b(mis\s+)?(autos?|auto[\s-]?tiradas?|automatizaciones|bucles?)\b/.test(norm)
  ) {
    return [{ type: 'list_autos' }];
  }

  // 2d) Accept pending trade or P2P sale ("acepto el trade / acepta el intercambio / acepto la oferta / acepto la compra")
  if (
    /\bacept(?:o|a)\s+(?:el\s+(?:trade|intercambio|cambio)|la\s+(?:oferta|compra|venta))\b/.test(norm)
  ) {
    return [{ type: 'user_accept' }];
  }

  // 2e) Periodic reminder ("recuerdame/avisame cada <N> <m/h/d> <mensaje>")
  const periodicMatch =
    /\b(?:recuerd\w*|recorda\w*|avis\w*|notific\w*)\s+cada\s+(\d+\s*(?:m(?:in(?:utos?)?)?|h(?:oras?)?|d(?:ias?)?))\s+(.{2,160})$/.exec(
      norm,
    );
  if (periodicMatch) {
    const rawInterval = (periodicMatch[1] ?? '').replace(/\s+/g, '');
    const intervalMatch = /^(\d+)([mhd])/i.exec(rawInterval);
    const interval = intervalMatch ? `${intervalMatch[1]}${intervalMatch[2]!.toLowerCase()}` : rawInterval;
    const message = sanitizeActionParam(periodicMatch[2] ?? '');
    if (interval && message) {
      return [{ type: 'auto_periodic', interval, duration: 'siempre', message }];
    }
  }

  // 3) Auto-roll loop ("hacer mis tiradas por mi ... automatica")
  if (
    /\b(tiradas?|tira\w*|\.?r)\b/.test(norm) &&
    /\b(por\s+mi|mis\s+tiradas)\b/.test(norm) &&
    /\b(automatic\w*|auto|siempre|cada\s+que)\b/.test(norm)
  ) {
    const durMatch = /\b(\d+\s*(?:d(?:ias?)?|h(?:oras?)?|sem(?:anas?)?)|una\s+semana|1\s+semana)\b/.exec(norm);
    let duration = '7d';
    if (durMatch) {
      const raw = durMatch[1] ?? '';
      duration = raw.includes('semana') ? '7d' : raw;
    }
    const claimBest = /\breclama\w*\b/.test(norm);
    return [{ type: 'auto_roll_loop', duration, claimBest }];
  }

  // 4) Post-.r delayed reminder loop ("recordarme 2 minutos despues de hacer mi .r ... automatica/siempre")
  const postCmdMatch =
    /\b(\d+\s*(?:m(?:in(?:utos?)?)?|s(?:eg(?:undos?)?)?|h(?:oras?)?))\s+despues\s+de\s+(?:hacer\s+|usar\s+|tirar\s+)?(?:mi\s+|un\s+)?\.?([a-z]{1,10})\b/.exec(
      norm,
    );
  if (postCmdMatch && /\b(recorda\w*|recuerd\w*|avis\w*|notific\w*)\b/.test(norm)) {
    const delay = (postCmdMatch[1] ?? '2m').replace(/\s+/g, '');
    const cmd = postCmdMatch[2] ?? 'r';
    return [
      {
        type: 'auto_on_cmd',
        command: cmd,
        delay,
        effect: 'remind_cd',
        payload: 'all',
        scope: 'self',
      },
    ];
  }

  // 5) Persistent CD watcher ("auto recordatorio de mi cd cada que ande listo" / "avisame siempre que mi cd este listo")
  if (
    /\b(cd|cooldown|tiradas?)\b/.test(norm) &&
    /\b(recorda\w*|recuerd\w*|avis\w*|notific\w*)\b/.test(norm) &&
    /\b(auto|automatic\w*|siempre|cada\s+(?:vez\s+)?que)\b/.test(norm)
  ) {
    return [{ type: 'auto_cd_watcher', duration: 'siempre' }];
  }

  // 6) One-shot CD reminder ("avisame cuando cargue mi cd")
  if (
    /\b(cd|cooldown|tiradas?)\b/.test(norm) &&
    /\b(recorda\w*|recuerd\w*|avis\w*|notific\w*)\b/.test(norm)
  ) {
    return [{ type: 'remind_cd', scope: 'all' }];
  }

  // 7) Asking Mei to show HER inventory ("muestra tu inventario", "deja ver tu inventario", "tus cartas")
  if (
    /\b(tu\s+(?:inv\w*|coleccion)|tus\s+cartas)\b/.test(norm) &&
    /\b(muestr\w*|enseñ\w*|ensen\w*|ver|pasa\w*|manda\w*|dame|saca\w*|tira\w*)\b/.test(norm)
  ) {
    return [{ type: 'inventory' }];
  }

  // 8) Asking Mei to show the SPEAKER's inventory ("muestra mi inventario", "mis cartas")
  if (
    /\b(mi\s+(?:inv\w*|coleccion)|mis\s+cartas)\b/.test(norm) &&
    /\b(muestr\w*|enseñ\w*|ensen\w*|ver|pasa\w*|manda\w*|dame)\b/.test(norm)
  ) {
    return [{ type: 'user_inv' }];
  }

  // 9) Daily mission request ("dame mi daily", "haz mi mision diaria")
  if (/\b(daily|mision\s+diaria|recompensa\s+diaria)\b/.test(norm)) {
    return [{ type: 'user_daily' }];
  }

  return [];
}
