import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { TempSandbox } from '../security/temp-sandbox.ts';
import {
  formatDurationCompact,
  GACHA_MAX_ROLLS,
  getRarityInfo,
  type GachaRarity,
} from './gacha-service.ts';

export interface CardDisplayFields {
  readonly name: string;
  readonly animeTitle: string | null;
  readonly rarity: string;
  readonly favorites: number;
  readonly value: number;
}

const execFileAsync = promisify(execFile);

const FFMPEG_FRAME_TIMEOUT_MS = 6_000;
const FFMPEG_FRAME_MAX_BUFFER = 10 * 1024 * 1024;
const MIN_REAL_IMAGE_BYTES = 64;
const DIVIDER = '──────────────────────';

export interface RarityTheme {
  readonly key: GachaRarity;
  readonly stars: string;
  readonly boldLabel: string;
  readonly accentHex: string;
  readonly midHex: string;
  readonly innerHex: string;
}

const RARITY_THEMES: Record<GachaRarity, RarityTheme> = {
  comun: {
    key: 'comun',
    stars: '★☆☆☆☆',
    boldLabel: '𝗖𝗢𝗠𝗨́𝗡',
    accentHex: '#94a3b8',
    midHex: '#e2e8f0',
    innerHex: '#12121a',
  },
  raro: {
    key: 'raro',
    stars: '★★☆☆☆',
    boldLabel: '𝗥𝗔𝗥𝗢',
    accentHex: '#3b82f6',
    midHex: '#bfdbfe',
    innerHex: '#12121a',
  },
  epico: {
    key: 'epico',
    stars: '★★★☆☆',
    boldLabel: '𝗘́𝗣𝗜𝗖𝗢',
    accentHex: '#a855f7',
    midHex: '#e9d5ff',
    innerHex: '#12121a',
  },
  legendario: {
    key: 'legendario',
    stars: '★★★★☆',
    boldLabel: '𝗟𝗘𝗚𝗘𝗡𝗗𝗔𝗥𝗜𝗢',
    accentHex: '#f59e0b',
    midHex: '#fef08a',
    innerHex: '#12121a',
  },
  mitico: {
    key: 'mitico',
    stars: '★★★★★',
    boldLabel: '𝗠𝗜́𝗧𝗜𝗖𝗢',
    accentHex: '#ef4444',
    midHex: '#fecaca',
    innerHex: '#12121a',
  },
};

export function getRarityTheme(rarity: string): RarityTheme {
  const info = getRarityInfo(rarity);
  return RARITY_THEMES[info.key] ?? RARITY_THEMES.comun;
}

function buildCardHeaderBox(card: CardDisplayFields): string[] {
  const rarity = getRarityInfo(card.rarity);
  const theme = getRarityTheme(card.rarity);
  return [
    `╔══ ${rarity.emoji} ${theme.boldLabel} · ${theme.stars} ══╗`,
    `✦ *${card.name}*`,
    '╚══════════════════════╝',
  ];
}

export interface FormatCardRollCaptionParams {
  card: CardDisplayFields;
  rollerName: string;
  rollIndex: number;
  totalRolls: number;
  rollsLeft?: number;
  nextResetInMs?: number;
  noCdMode?: boolean;
  isAutoRoll?: boolean;
  isMei?: boolean;
}

export function formatCardRollCaption(params: FormatCardRollCaptionParams): string {
  const { card, rollerName, rollIndex, totalRolls } = params;
  const favsFormatted = card.favorites.toLocaleString('en-US');
  const valueFormatted = card.value.toLocaleString('en-US');

  let footer: string;
  if (params.isAutoRoll) {
    footer = `🤖🎲 Auto-tirada *${rollIndex}/${totalRolls}* de *${rollerName}*`;
  } else if (params.noCdMode) {
    footer = params.isMei
      ? `🎲 Tirada *${rollIndex}/${totalRolls}* de *Mei* · ⚡ *Sin CD (test)*`
      : `🎲 Tirada *${rollIndex}/${totalRolls}* · ⚡ *Modo Admin Sin CD*`;
  } else if (params.isMei) {
    const left = params.rollsLeft ?? 0;
    const reset = params.nextResetInMs ? formatDurationCompact(params.nextResetInMs) : '—';
    footer = `🎲 Tirada *${rollIndex}/${totalRolls}* de *Mei* (${left}/${GACHA_MAX_ROLLS} restantes · recarga en ${reset})`;
  } else {
    const left = params.rollsLeft ?? 0;
    const reset = params.nextResetInMs ? formatDurationCompact(params.nextResetInMs) : '—';
    footer = `🎲 Tirada *${rollIndex}/${totalRolls}* · Restantes: *${left}/${GACHA_MAX_ROLLS}* · Recarga en ${reset}`;
  }

  const claimHint = params.isMei
    ? `Responde a esta foto con \`.c\` para reclamarla (2 min de protección para *${rollerName}*, expira en 30 min).`
    : `Responde a esta foto con \`.c\` o \`.cpay\` para reclamarla (2 min de protección para *${rollerName}*, expira en 30 min).`;

  return [
    ...buildCardHeaderBox(card),
    ...(card.animeTitle ? [`🎬 *Obra:* ${card.animeTitle}`] : []),
    `❤️ *Favoritos:* ${favsFormatted}`,
    `🪙 *Valor:* ${valueFormatted} monedas`,
    DIVIDER,
    claimHint,
    footer,
  ].join('\n');
}

export interface FormatCardInspectCaptionParams {
  card: CardDisplayFields;
  slot: number;
  ownerName: string;
}

export function formatCardInspectCaption(params: FormatCardInspectCaptionParams): string {
  const { card, slot, ownerName } = params;
  return [
    ...buildCardHeaderBox(card),
    `🏷️ *Slot:* #${slot}`,
    ...(card.animeTitle ? [`🎬 *Obra:* ${card.animeTitle}`] : []),
    `❤️ *Favoritos:* ${card.favorites.toLocaleString('en-US')}`,
    `🪙 *Valor:* ${card.value.toLocaleString('en-US')} monedas`,
    `👤 *Dueño:* ${ownerName}`,
  ].join('\n');
}

export interface FormatInventoryMessageParams {
  ownerName: string;
  totalCards: number;
  coins: number;
  items: ReadonlyArray<{ slot: number; card: CardDisplayFields }>;
  rarityFilter?: GachaRarity | null;
  page?: number;
  pageSize?: number;
  isMei?: boolean;
}

const RARITY_DISPLAY_ORDER: readonly GachaRarity[] = [
  'mitico',
  'legendario',
  'epico',
  'raro',
  'comun',
];

function buildRarityBreakdownBar(
  items: ReadonlyArray<{ card: CardDisplayFields }>,
): string | null {
  if (items.length === 0) return null;
  const counts: Record<GachaRarity, number> = {
    mitico: 0,
    legendario: 0,
    epico: 0,
    raro: 0,
    comun: 0,
  };
  for (const it of items) {
    const key = getRarityInfo(it.card.rarity).key;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const parts = RARITY_DISPLAY_ORDER
    .filter((key) => counts[key] > 0)
    .map((key) => `${getRarityInfo(key).emoji} ${counts[key]}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatInventoryMessage(params: FormatInventoryMessageParams): string {
  const pageSize = params.pageSize ?? 50;
  const totalPages = Math.max(1, Math.ceil(params.items.length / pageSize));
  const safePage = Math.min(Math.max(1, params.page ?? 1), totalPages);
  const coinsFormatted = params.coins.toLocaleString('en-US');

  const pageSuffix = totalPages > 1 ? ` — Pág. ${safePage}/${totalPages}` : '';
  const header: string[] = [
    `╔══ 🎒 𝗖𝗢𝗟𝗘𝗖𝗖𝗜𝗢́𝗡 · *${params.ownerName}* ══╗`,
    `🃏 *Cartas:* ${params.totalCards} · 🪙 *Monedas:* ${coinsFormatted}${pageSuffix}`,
  ];

  if (params.rarityFilter) {
    const info = getRarityInfo(params.rarityFilter);
    header.push(`🔎 *Filtro:* ${info.emoji} ${info.label} (${params.items.length})`);
  } else {
    const breakdown = buildRarityBreakdownBar(params.items);
    if (breakdown) {
      header.push(breakdown);
    }
  }
  header.push('╚══════════════════════╝');

  if (params.items.length === 0) {
    const emptyText = params.isMei
      ? 'Todavía no tengo cartas en este grupo.'
      : params.rarityFilter
        ? 'No tienes cartas de esa rareza en este grupo todavía.'
        : 'Todavía no tienes cartas en este grupo. Usa `.r` para tirar y `.c` respondiendo a la carta para reclamarla.';
    return [...header, '', emptyText].join('\n');
  }

  const startIdx = (safePage - 1) * pageSize;
  const slice = params.items.slice(startIdx, startIdx + pageSize);
  const rows = slice.map(({ slot, card }) => {
    const rarity = getRarityInfo(card.rarity);
    const val = card.value.toLocaleString('en-US');
    const favs = card.favorites.toLocaleString('en-US');
    return params.isMei
      ? `*#${slot}* ${rarity.emoji} *${card.name}* — ${val} 🪙`
      : `*#${slot}* ${rarity.emoji} *${card.name}* — ${val} 🪙 · ${favs} ❤️`;
  });

  const lines = [...header, '', ...rows];

  if (totalPages > 1) {
    const filterPart = params.rarityFilter ? `${params.rarityFilter} ` : '';
    const nextHint =
      safePage < totalPages
        ? `Usa \`.inv ${filterPart}${safePage + 1}\` para ver la página ${safePage + 1}/${totalPages}.`
        : `Página final (${safePage}/${totalPages}). Usa \`.inv 1\` para volver al inicio.`;
    lines.push('', DIVIDER, `📄 _${nextHint}_`);
  } else if (!params.isMei) {
    lines.push('', DIVIDER);
  }

  if (!params.isMei) {
    lines.push('Usa `.card <nº>` para ver la foto o `.vender <nº>` para venderla.');
  }

  return lines.join('\n');
}

export interface FormatTradeProposalMessageParams {
  proposerName: string;
  targetName: string;
  proposerCard: CardDisplayFields;
  targetCard: CardDisplayFields;
  proposerSlot: number;
  targetSlot: number;
  isMeiProposal?: boolean;
}

export function formatTradeProposalMessage(params: FormatTradeProposalMessageParams): string {
  const rA = getRarityInfo(params.proposerCard.rarity);
  const tA = getRarityTheme(params.proposerCard.rarity);
  const rB = getRarityInfo(params.targetCard.rarity);
  const tB = getRarityTheme(params.targetCard.rarity);

  const title = '╔══ 🤝 *Propuesta de intercambio* ══╗';

  const confirmLine = params.isMeiProposal
    ? `Tienes *60 segundos* para confirmar con \`.aceptar\` (o diciéndome *"acepto"*).`
    : `*${params.targetName}*, manda \`.aceptar\` en los próximos *60 segundos* para confirmar.`;

  return [
    title,
    `• *${params.proposerName}* ofrece:`,
    `  ${rA.emoji} *${params.proposerCard.name}* _(${rA.label} · ${tA.stars} · #${params.proposerSlot})_`,
    '⇅',
    `• *${params.targetName}* entrega:`,
    `  ${rB.emoji} *${params.targetCard.name}* _(${rB.label} · ${tB.stars} · #${params.targetSlot})_`,
    '╚══════════════════════╝',
    confirmLine,
  ].join('\n');
}

function detectFrameableImageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length < MIN_REAL_IMAGE_BYTES) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/**
 * Adds a sleek double rarity frame around a card image using ONLY ffmpeg `pad`
 * filters (zero `drawtext` / system font dependencies, identical on Arch & Termux ARM64).
 * Silently returns the original buffer if sandbox is absent, input is not a real image,
 * or ffmpeg fails/times out.
 */
export async function frameCardImageWithRarity(
  imageBuffer: Buffer,
  rarity: string,
  sandbox?: TempSandbox,
  ffmpegBin = 'ffmpeg',
): Promise<Buffer> {
  if (!sandbox || imageBuffer.length > FFMPEG_FRAME_MAX_BUFFER) {
    return imageBuffer;
  }

  const ext = detectFrameableImageExt(imageBuffer);
  if (!ext) {
    return imageBuffer;
  }

  const theme = getRarityTheme(rarity);
  const filter = [
    `pad=iw+12:ih+12:6:6:color=${theme.innerHex}`,
    `pad=iw+4:ih+4:2:2:color=${theme.midHex}`,
    `pad=iw+28:ih+28:14:14:color=${theme.accentHex}`,
  ].join(',');

  try {
    return await sandbox.withSession(async (session) => {
      const inputPath = session.filePath(ext);
      const outputPath = session.filePath('jpg');
      await writeFile(inputPath, imageBuffer);

      await execFileAsync(
        ffmpegBin,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          inputPath,
          '-vf',
          filter,
          '-frames:v',
          '1',
          '-q:v',
          '2',
          outputPath,
        ],
        {
          shell: false,
          timeout: FFMPEG_FRAME_TIMEOUT_MS,
          maxBuffer: FFMPEG_FRAME_MAX_BUFFER,
        },
      );

      const framed = await readFile(outputPath);
      if (
        framed.length >= MIN_REAL_IMAGE_BYTES &&
        framed[0] === 0xff &&
        framed[1] === 0xd8 &&
        framed[2] === 0xff
      ) {
        return framed;
      }
      return imageBuffer;
    });
  } catch {
    return imageBuffer;
  }
}
