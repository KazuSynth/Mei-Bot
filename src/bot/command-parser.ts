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
  User: 'user',
  Roll: 'r',
  Claim: 'c',
  Cooldown: 'cd',
  Inventory: 'inv',
  Card: 'card',
  Sell: 'vender',
  BuyCard: 'comprar',
  Trade: 'trade',
  AcceptTrade: 'aceptar',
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
  user: CommandName.User,
  r: CommandName.Roll,
  c: CommandName.Claim,
  cd: CommandName.Cooldown,
  cooldown: CommandName.Cooldown,
  inv: CommandName.Inventory,
  coleccion: CommandName.Inventory,
  card: CommandName.Card,
  vender: CommandName.Sell,
  comprar: CommandName.BuyCard,
  trade: CommandName.Trade,
  aceptar: CommandName.AcceptTrade,
};

/**
 * Parses a dot-prefixed WhatsApp command (e.g. `.s`, `.sa`, `.chat hola`, `.tk https://...`).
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
