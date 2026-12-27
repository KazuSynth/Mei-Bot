/**
 * Strict allowlist parser for Mei AI self-triggered bot/game/admin actions (OWASP LLM05 / LLM06).
 * - Normal users can ONLY trigger safe game/search/info actions.
 * - Admin actions (`admin_*`) are ALWAYS re-verified in code against `auth.isAdmin(...)`
 *   before execution (never trusted to the LLM alone).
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
  | { type: 'accept' }
  | { type: 'help' }
  | { type: 'status' }
  | { type: 'search_anime'; query: string }
  | { type: 'search_manga'; query: string }
  | { type: 'search_game'; query: string }
  | { type: 'admin_ban'; target: string; duration: string }
  | { type: 'admin_unban'; target: string }
  | { type: 'admin_deluser'; target: string }
  | { type: 'admin_nocd'; enabled: boolean }
  | { type: 'admin_ls' }
  | { type: 'admin_iaoff' }
  | { type: 'admin_revoke_chat' };

export interface ParsedMeiAiReply {
  text: string;
  actions: MeiAiAction[];
}

export function isAdminAiAction(action: MeiAiAction): boolean {
  return action.type.startsWith('admin_');
}

const MAX_ACTIONS_PER_TURN = 2;
const ACTION_TAG_REGEX = /\[\[\s*ACTION\s*:\s*([A-Z_]+)(?:\s*:\s*([^\]]+?))?\s*\]\]/gi;

const CARD_OR_GAME_TOPIC_REGEX =
  /\b(cartas?|gacha|tiradas?|tirar|tira|ruleta|reclama\w*|claim|cpay|cd|cooldown|enfriamiento|inventario|coleccion|colección|monedas?|vender|vende\w*|comprar|compra\w*|trade\w*|intercambi\w*|mitic[oa]s?|mític[oa]s?|legendari[oa]s?|epic[oa]s?|épic[oa]s?|rar[oa]s?|anime|manga|personajes?|serie|anilist|honkai|star\s*rail|hsr|genshin|wuthering|wuwa|zenless|zzz|blue\s*archive|fgo|fate|uma\s*musume|juega|jugar|juegues|comandos?|menu|menú|ayuda|help|status|estado|ram|uptime)\b|\.(r|c|cpay|cd|inv|card|vender|comprar|trade|aceptar|anime|manga|juego|gacha|buscar)\b/i;

const ADMIN_ORDER_TOPIC_REGEX =
  /\b(ban\w*|desban\w*|unban|sancion\w*|mute\w*|silenci\w*|borra\w*\s*(?:el\s*)?user|elimina\w*\s*(?:el\s*)?user|nocd|sin\s*cd|lista\s*de\s*usuarios|usuarios\s*registrados|iaoff|apaga\w*\s*(?:la\s*)?ia|salte\s*del\s*grupo|sal\s*del\s*grupo|quita\w*\s*permisos)\b/i;

/**
 * Determines whether a user message is actually talking about the card game / bot functions
 * so Mei does NOT get card-game state injected during normal everyday conversations
 * (preventing hallucinations and off-topic card chatter).
 */
export function isCardOrBotTopic(prompt: string): boolean {
  return CARD_OR_GAME_TOPIC_REGEX.test(prompt);
}

/**
 * Determines whether an admin message might be giving Mei an administrative order.
 */
export function isAdminOrderTopic(prompt: string): boolean {
  return ADMIN_ORDER_TOPIC_REGEX.test(prompt);
}

function sanitizeActionParam(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

export function parseMeiAiActions(rawReply: string): ParsedMeiAiReply {
  const actions: MeiAiAction[] = [];
  const seen = new Set<string>();

  for (const match of rawReply.matchAll(ACTION_TAG_REGEX)) {
    if (actions.length >= MAX_ACTIONS_PER_TURN) {
      break;
    }
    const op = (match[1] ?? '').trim().toUpperCase();
    const rawParam = sanitizeActionParam(match[2] ?? '');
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
      case 'ACCEPT':
      case 'BUY':
        parsed = { type: 'accept' };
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
      case 'ADMIN_BAN': {
        const sepIdx = rawParam.includes('|') ? rawParam.indexOf('|') : rawParam.indexOf(':');
        if (sepIdx > 0) {
          const target = sanitizeActionParam(rawParam.slice(0, sepIdx));
          const duration = sanitizeActionParam(rawParam.slice(sepIdx + 1));
          if (target && duration) {
            parsed = { type: 'admin_ban', target, duration };
          }
        }
        break;
      }
      case 'ADMIN_UNBAN':
        if (rawParam) {
          parsed = { type: 'admin_unban', target: rawParam };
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
      case 'ADMIN_REVOKE_CHAT':
        parsed = { type: 'admin_revoke_chat' };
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
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: cleanText,
    actions,
  };
}
