/**
 * Strict allowlist parser for Mei AI self-triggered bot/game actions (OWASP LLM05 / LLM06).
 * Only safe, non-administrative, game/info actions are permitted; all unknown or admin tags
 * are silently stripped without execution.
 */

export type MeiAiAction =
  | { type: 'roll' }
  | { type: 'play' }
  | { type: 'claim' }
  | { type: 'cooldown' }
  | { type: 'inventory' }
  | { type: 'card'; slot: number }
  | { type: 'sell'; slot: number }
  | { type: 'accept' }
  | { type: 'help' }
  | { type: 'status' };

export interface ParsedMeiAiReply {
  text: string;
  actions: MeiAiAction[];
}

const MAX_ACTIONS_PER_TURN = 2;
const ACTION_TAG_REGEX = /\[\[\s*ACTION\s*:\s*([A-Z_]+)(?:\s*:\s*(\d{1,4}))?\s*\]\]/gi;

export function parseMeiAiActions(rawReply: string): ParsedMeiAiReply {
  const actions: MeiAiAction[] = [];
  const seen = new Set<string>();

  for (const match of rawReply.matchAll(ACTION_TAG_REGEX)) {
    if (actions.length >= MAX_ACTIONS_PER_TURN) {
      break;
    }
    const op = (match[1] ?? '').trim().toUpperCase();
    const argRaw = match[2];
    const slot = argRaw ? Number.parseInt(argRaw, 10) : 0;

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
      default:
        parsed = null;
        break;
    }

    if (parsed) {
      const dedupeKey =
        parsed.type === 'card' || parsed.type === 'sell'
          ? `${parsed.type}:${parsed.slot}`
          : parsed.type;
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
