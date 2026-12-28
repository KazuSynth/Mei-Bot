export const CommandName = {
  Start: 'start',
  Stop: 'stop',
  Help: 'help',
  Status: 'status',
  Sticker: 's',
  StickerAudio: 'sa',
  Chat: 'chat',
  NewChat: 'newchat',
  EndChat: 'endchat',
  TikTok: 'tk',
  Twitter: 'x',
  YouTube: 'yt',
  Instagram: 'ig',
  Admin: 'admin',
  Ls: 'ls',
  IaOff: 'iaoff',
  IaOn: 'iaon',
  NoCd: 'nocd',
  Ban: 'ban',
  Unban: 'unban',
  Kick: 'kick',
  Add: 'add',
  Rules: 'reglas',
  Remind: 'recordar',
  Reminders: 'recordatorios',
  Auto: 'auto',
  User: 'user',
  Roll: 'r',
  Claim: 'c',
  ClaimPay: 'cpay',
  Daily: 'daily',
  Cooldown: 'cd',
  Inventory: 'inv',
  Card: 'card',
  Sell: 'vender',
  BuyCard: 'comprar',
  Trade: 'trade',
  AcceptTrade: 'aceptar',
  SearchAnime: 'anime',
  SearchManga: 'manga',
  SearchGame: 'juego',
} as const;

export type CommandName = (typeof CommandName)[keyof typeof CommandName];

export interface ParsedCommand {
  name: CommandName;
  args: string;
  raw: string;
}

const COMMAND_ALIASES: Record<string, CommandName> = {
  start: CommandName.Start,
  stop: CommandName.Stop,
  help: CommandName.Help,
  menu: CommandName.Help,
  status: CommandName.Status,
  s: CommandName.Sticker,
  sticker: CommandName.Sticker,
  sa: CommandName.StickerAudio,
  chat: CommandName.Chat,
  newchat: CommandName.NewChat,
  endchat: CommandName.EndChat,
  tk: CommandName.TikTok,
  tiktok: CommandName.TikTok,
  x: CommandName.Twitter,
  tw: CommandName.Twitter,
  twitter: CommandName.Twitter,
  yt: CommandName.YouTube,
  youtube: CommandName.YouTube,
  ig: CommandName.Instagram,
  insta: CommandName.Instagram,
  instagram: CommandName.Instagram,
  admin: CommandName.Admin,
  ls: CommandName.Ls,
  iaoff: CommandName.IaOff,
  iaon: CommandName.IaOn,
  nocd: CommandName.NoCd,
  ban: CommandName.Ban,
  unban: CommandName.Unban,
  desbanear: CommandName.Unban,
  kick: CommandName.Kick,
  sacar: CommandName.Kick,
  expulsar: CommandName.Kick,
  add: CommandName.Add,
  anadir: CommandName.Add,
  agregar: CommandName.Add,
  regla: CommandName.Rules,
  reglas: CommandName.Rules,
  rule: CommandName.Rules,
  rules: CommandName.Rules,
  recordar: CommandName.Remind,
  remind: CommandName.Remind,
  avisar: CommandName.Remind,
  aviso: CommandName.Remind,
  recordatorios: CommandName.Reminders,
  reminders: CommandName.Reminders,
  avisos: CommandName.Reminders,
  auto: CommandName.Auto,
  autos: CommandName.Auto,
  bucle: CommandName.Auto,
  bucles: CommandName.Auto,
  rutina: CommandName.Auto,
  rutinas: CommandName.Auto,
  user: CommandName.User,
  r: CommandName.Roll,
  c: CommandName.Claim,
  cpay: CommandName.ClaimPay,
  daily: CommandName.Daily,
  diaria: CommandName.Daily,
  diario: CommandName.Daily,
  mision: CommandName.Daily,
  cd: CommandName.Cooldown,
  cooldown: CommandName.Cooldown,
  inv: CommandName.Inventory,
  coleccion: CommandName.Inventory,
  card: CommandName.Card,
  vender: CommandName.Sell,
  comprar: CommandName.BuyCard,
  trade: CommandName.Trade,
  aceptar: CommandName.AcceptTrade,
  anime: CommandName.SearchAnime,
  buscar: CommandName.SearchAnime,
  serie: CommandName.SearchAnime,
  manga: CommandName.SearchManga,
  juego: CommandName.SearchGame,
  gacha: CommandName.SearchGame,
};

const MIN_BAN_DURATION_MS = 30 * 1000; // 30 seconds
const MAX_BAN_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Parses flexible human durations for `.ban` (e.g. `15m`, `30min`, `2h`, `1d`, `1h30m`,
 * `45` (defaults to minutes), `10 minutos`, `2 horas`, `3 dias`).
 * Returns null if invalid; clamps valid durations between 30s and 30d.
 */
export function parseFlexibleDurationMs(rawInput: string): number | null {
  const clean = rawInput
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!clean) return null;

  // Plain integer -> treated as minutes (e.g. `.ban @user 45` => 45 min)
  if (/^\d{1,5}$/.test(clean)) {
    const mins = Number.parseInt(clean, 10);
    if (!Number.isFinite(mins) || mins <= 0) return null;
    return Math.min(MAX_BAN_DURATION_MS, Math.max(MIN_BAN_DURATION_MS, mins * 60 * 1000));
  }

  // Compound or single unit patterns: `1h30m`, `15m`, `2 horas`, `30s`, `2d`
  const tokenRegex = /(\d{1,5})\s*(d(?:ias?)?|h(?:oras?|rs?)?|m(?:in(?:utos?)?)?|s(?:eg(?:undos?)?)?)(?=$|[\s,y+\d])/g;
  let totalMs = 0;
  let matchedAnything = false;
  let consumed = '';

  for (const match of clean.matchAll(tokenRegex)) {
    const value = Number.parseInt(match[1] ?? '0', 10);
    const unit = (match[2] ?? '').charAt(0);
    if (!Number.isFinite(value) || value <= 0) continue;
    matchedAnything = true;
    consumed += match[0];

    if (unit === 'd') totalMs += value * 24 * 60 * 60 * 1000;
    else if (unit === 'h') totalMs += value * 60 * 60 * 1000;
    else if (unit === 'm') totalMs += value * 60 * 1000;
    else if (unit === 's') totalMs += value * 1000;
  }

  // Reject trailing garbage if significant non-whitespace text wasn't part of duration tokens
  const leftover = clean.replace(tokenRegex, '').replace(/[\s,y+]+/g, '');
  if (!matchedAnything || leftover.length > 0 || totalMs <= 0) {
    return null;
  }

  return Math.min(MAX_BAN_DURATION_MS, Math.max(MIN_BAN_DURATION_MS, totalMs));
}

/**
 * Parses a dot-prefixed WhatsApp command (e.g. `.s`, `.sa`, `.chat hola`, `.ban @user 2h`).
 * Returns null if the message does not match a known command.
 */
export function parseCommand(rawText: string): ParsedCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('.') || trimmed.length < 2) {
    return null;
  }

  // Avoid matching ellipses like "..." or decimal numbers like ".5"
  if (trimmed.startsWith('..')) {
    return null;
  }

  const match = /^\.([a-zA-Z]{1,16})(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return null;
  }

  const token = (match[1] ?? '').toLowerCase();
  const canonical = COMMAND_ALIASES[token];
  if (!canonical) {
    return null;
  }

  return {
    name: canonical,
    args: (match[2] ?? '').trim(),
    raw: trimmed,
  };
}
