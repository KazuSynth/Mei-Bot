import { randomInt } from 'node:crypto';
import type { Logger } from 'pino';
import {
  DEFAULT_GACHA_STARTING_COINS,
  normalizeCanonicalUserId,
  type BotDatabase,
  type GachaCardCacheRecord,
  type UserCardRecord,
} from '../db/database.ts';
import { validateAllowedHostHttpsUrl, type DnsResolver } from '../security/url-validator.ts';
import { AppError, ValidationError } from '../utils/errors.ts';
import {
  ALLOWED_GACHA_GAME_IMAGE_HOSTS,
  GACHA_GAMES,
  GachaGamesCatalog,
  resolveGachaGameByQuery,
} from './gacha-games-catalog.ts';
import { detectMediaSignature } from './sticker-service.ts';

export const GachaRarity = {
  Comun: 'comun',
  Raro: 'raro',
  Epico: 'epico',
  Legendario: 'legendario',
  Mitico: 'mitico',
} as const;

export type GachaRarity = (typeof GachaRarity)[keyof typeof GachaRarity];

export interface RarityInfo {
  key: GachaRarity;
  label: string;
  emoji: string;
  value: number;
}

export const RARITY_TABLE: Record<GachaRarity, RarityInfo> = {
  comun: { key: 'comun', label: 'Común', emoji: '⚪', value: 50 },
  raro: { key: 'raro', label: 'Raro', emoji: '🔵', value: 150 },
  epico: { key: 'epico', label: 'Épico', emoji: '🟣', value: 400 },
  legendario: { key: 'legendario', label: 'Legendario', emoji: '🟡', value: 1000 },
  mitico: { key: 'mitico', label: 'Mítico', emoji: '🔴', value: 2500 },
};

export const MEI_BOT_PLAYER_ID = 'mei_bot';
export const GACHA_STARTING_COINS = DEFAULT_GACHA_STARTING_COINS; // 1,000 starting coins per player/group
export const GACHA_CPAY_COST = 500; // Paid claim without cooldown (`.cpay`)
export const GACHA_MAX_ROLLS = 3;
export const GACHA_ROLL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const GACHA_CLAIM_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes
export const GACHA_DROP_EXPIRY_MS = 30 * 60 * 1000; // 30 minutes
export const GACHA_ROLLER_PROTECTION_MS = 2 * 60 * 1000; // 2 minutes
export const GACHA_TRADE_EXPIRY_MS = 60 * 1000; // 60 seconds
export const GACHA_SALE_EXPIRY_MS = 60 * 1000; // 60 seconds
export const GACHA_DAILY_MIN_COINS = 500;
export const GACHA_DAILY_MAX_COINS = 10_000;

const VENEZUELA_RESET_SHIFT_MS = 9 * 60 * 60 * 1000; // UTC-4 (Venezuela) + 5h (05:00 AM VET reset) = UTC-9
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const DAILY_MISSION_PROMPTS: readonly string[] = [
  'Entrenaste a tu equipo en las rutas de Teselia',
  'Completaste el encargo diario del Centro Pokémon',
  'Ganaste un combate rápido en el Metro Batalla',
  'Exploraste el Bosque Azulejo en busca de tesoros',
  'Ayudaste a la Profesora Encina con su investigación',
  'Desafiaste a un entrenador en Ciudad Mayólica',
  'Encontraste un cofre olvidado en las Ruinas Submarinas',
];

/**
 * Returns the current daily mission cycle key (`YYYY-MM-DD`) and exact ms until the
 * next reset at 05:00 AM Venezuela time (America/Caracas, fixed UTC-4, no DST).
 */
export function getVenezuelaDailyCycleInfo(nowMs: number): {
  cycleKey: string;
  nextResetInMs: number;
} {
  const shifted = nowMs - VENEZUELA_RESET_SHIFT_MS;
  const cycleKey = new Date(shifted).toISOString().slice(0, 10);
  const elapsedInCycle = ((shifted % ONE_DAY_MS) + ONE_DAY_MS) % ONE_DAY_MS;
  const nextResetInMs = ONE_DAY_MS - elapsedInCycle;
  return { cycleKey, nextResetInMs };
}

/**
 * Rolls a weighted daily mission coin reward between 500 and 10,000 (in clean 50-coin steps),
 * where higher rewards are progressively rarer:
 * - 50%: 500 – 1,200 🪙
 * - 28%: 1,250 – 2,500 🪙
 * - 14%: 2,550 – 4,500 🪙
 * -  6%: 4,550 – 7,000 🪙
 * -  2%: 7,050 – 10,000 🪙 (Jackpot!)
 */
export function rollDailyRewardCoins(
  randomIntFn: (min: number, maxExclusive: number) => number = (min, max) => randomInt(min, max),
): { coins: number; tierLabel: string; tierEmoji: string } {
  const bucket = randomIntFn(0, 100);
  let minSteps: number;
  let maxSteps: number;
  let tierLabel: string;
  let tierEmoji: string;

  if (bucket < 50) {
    minSteps = 10; // 500
    maxSteps = 24; // 1,200
    tierLabel = 'Estándar';
    tierEmoji = '⚪';
  } else if (bucket < 78) {
    minSteps = 25; // 1,250
    maxSteps = 50; // 2,500
    tierLabel = 'Buena racha';
    tierEmoji = '🔵';
  } else if (bucket < 92) {
    minSteps = 51; // 2,550
    maxSteps = 90; // 4,500
    tierLabel = 'Épica';
    tierEmoji = '🟣';
  } else if (bucket < 98) {
    minSteps = 91; // 4,550
    maxSteps = 140; // 7,000
    tierLabel = 'Legendaria';
    tierEmoji = '🟡';
  } else {
    minSteps = 141; // 7,050
    maxSteps = 200; // 10,000
    tierLabel = '¡JACKPOT MÍTICO!';
    tierEmoji = '🔴';
  }

  const steps = randomIntFn(minSteps, maxSteps + 1);
  return {
    coins: Math.min(GACHA_DAILY_MAX_COINS, Math.max(GACHA_DAILY_MIN_COINS, steps * 50)),
    tierLabel,
    tierEmoji,
  };
}

/**
 * Maximum allowed P2P sale price: up to 3x the card's base coin value
 * (prevents economy inflation / `.cpay` abuse).
 */
export function getMaxPlayerSalePrice(baseValue: number): number {
  const safeBase = Number.isFinite(baseValue) && baseValue > 0 ? Math.floor(baseValue) : 1;
  return Math.max(1, safeBase * 3);
}

/**
 * Common Spanish / English anime & manga community nicknames mapped to canonical AniList titles
 * so `.anime` / `.manga` / `.buscar` finds series instantly even by fandom slang.
 */
const SERIES_COMMUNITY_ALIASES: Record<string, string> = {
  snk: 'Shingeki no Kyojin',
  aot: 'Shingeki no Kyojin',
  'ataque a los titanes': 'Shingeki no Kyojin',
  'ataque de los titanes': 'Shingeki no Kyojin',
  shingeki: 'Shingeki no Kyojin',
  jjk: 'Jujutsu Kaisen',
  csm: 'Chainsaw Man',
  'el hombre motosierra': 'Chainsaw Man',
  'hombre motosierra': 'Chainsaw Man',
  motosierra: 'Chainsaw Man',
  kny: 'Kimetsu no Yaiba',
  kimetsu: 'Kimetsu no Yaiba',
  'guardianes de la noche': 'Kimetsu no Yaiba',
  'demon slayer': 'Kimetsu no Yaiba',
  bnha: 'Boku no Hero Academia',
  mha: 'Boku no Hero Academia',
  hxh: 'Hunter x Hunter',
  'cazador x': 'Hunter x Hunter',
  fma: 'Fullmetal Alchemist: Brotherhood',
  fmab: 'Fullmetal Alchemist: Brotherhood',
  op: 'One Piece',
  opm: 'One Punch Man',
  dbz: 'Dragon Ball Z',
  dbs: 'Dragon Ball Super',
  eva: 'Neon Genesis Evangelion',
  evangelion: 'Neon Genesis Evangelion',
  jojo: 'JoJo no Kimyou na Bouken',
  jojos: 'JoJo no Kimyou na Bouken',
  'los siete pecados capitales': 'Nanatsu no Taizai',
  '7 pecados capitales': 'Nanatsu no Taizai',
  'caballeros del zodiaco': 'Saint Seiya',
  'los caballeros del zodiaco': 'Saint Seiya',
  'super campeones': 'Captain Tsubasa',
  sao: 'Sword Art Online',
  rezero: 'Re:Zero kara Hajimeru Isekai Seikatsu',
  're zero': 'Re:Zero kara Hajimeru Isekai Seikatsu',
  konosuba: 'Kono Subarashii Sekai ni Shukufuku wo!',
  tg: 'Tokyo Ghoul',
  frieren: 'Sousou no Frieren',
  dnd: 'Dandadan',
  'dandadan': 'Dandadan',
  'solo leveling': 'Ore dake Level Up na Ken',
};

export function normalizeSeriesSearchQuery(rawQuery: string): string {
  const clean = rawQuery
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  const key = clean
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return SERIES_COMMUNITY_ALIASES[key] ?? clean;
}

const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co';
const ANILIST_MIN_INTERVAL_MS = 700; // <= ~85 req/min (comfortably under AniList's 90 req/min limit)
const ANILIST_TIMEOUT_MS = 8_000;
const ANILIST_ID_OFFSET = 1_000_000_000; // Keeps IDs consistent with existing SQLite collections
const IMAGE_TIMEOUT_MS = 10_000;
const MAX_CARD_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap
const MAX_PENDING_DROPS = 500;
const MAX_PENDING_TRADES = 200;

interface WeightedGachaTier {
  rarity: GachaRarity;
  weight: number; // Cumulative / share out of 100
  minPage: number; // Inclusive AniList Top page (25 chars/page)
  maxPage: number; // Inclusive AniList Top page
}

/**
 * Balanced weighted gacha pull table (odds per rolled card stay fixed regardless of floors):
 * -  3% Mítico     (AniList top pages 1–3)
 * -  9% Legendario (AniList top pages 4–13 + protagonists everywhere)
 * - 23% Épico      (AniList top pages 14–38)
 * - 35% Raro       (AniList top pages 39–95)
 * - 30% Común      (supporting cast of mid-size series, pages 1–60)
 */
export const GACHA_WEIGHTED_TIERS: readonly WeightedGachaTier[] = [
  { rarity: GachaRarity.Mitico, weight: 3, minPage: 1, maxPage: 3 },
  { rarity: GachaRarity.Legendario, weight: 9, minPage: 4, maxPage: 13 },
  { rarity: GachaRarity.Epico, weight: 23, minPage: 14, maxPage: 38 },
  { rarity: GachaRarity.Raro, weight: 35, minPage: 39, maxPage: 95 },
  { rarity: GachaRarity.Comun, weight: 30, minPage: 1, maxPage: 60 },
];

const ALLOWED_ANILIST_API_HOSTS = new Set(['graphql.anilist.co']);
const ALLOWED_CARD_IMAGE_HOSTS = new Set<string>([
  's4.anilist.co',
  'cdn.myanimelist.net',
  ...ALLOWED_GACHA_GAME_IMAGE_HOSTS,
]);

export type AniListCharacterRole = 'MAIN' | 'SUPPORTING' | 'BACKGROUND';

const RARITY_ORDER: readonly GachaRarity[] = [
  GachaRarity.Comun,
  GachaRarity.Raro,
  GachaRarity.Epico,
  GachaRarity.Legendario,
  GachaRarity.Mitico,
];

/** 0 = Común ... 4 = Mítico (unknown keys count as Común). */
export function rarityRank(rarity: string): number {
  const idx = RARITY_ORDER.indexOf(rarity as GachaRarity);
  return idx < 0 ? 0 : idx;
}

/**
 * Community visibility multiplier from the size of the franchise on AniList.
 * A side character with 1,100 favourites in a 650k-member series (e.g. Wilhelm in Re:Zero)
 * is far better known than a 1,100-fav lead of a niche show, so big franchises weigh more.
 */
export function getFranchiseVisibilityMultiplier(mediaPopularity: number): number {
  if (mediaPopularity >= 600_000) return 2;
  if (mediaPopularity >= 400_000) return 1.7;
  if (mediaPopularity >= 250_000) return 1.45;
  if (mediaPopularity >= 120_000) return 1.2;
  return 1;
}

/**
 * Community-calibrated rarity (AniList favourites × franchise visibility + protagonist floor):
 * - Mítico     (🔴 2,500 🪙): score >= 14,000 AND >= 9,000 raw favourites (true global icons)
 * - Legendario (🟡 1,000 🪙): score >= 5,000 — OR any protagonist / main character (role MAIN)
 * - Épico      (🟣   400 🪙): score >= 1,600
 * - Raro       (🔵   150 🪙): score >= 500 — OR any named character of a 400k+ franchise
 * - Común      (⚪    50 🪙): everything else (truly niche characters)
 */
export function calculateRarityFromFavorites(
  favorites: number,
  mediaPopularity?: number,
  role?: AniListCharacterRole | null,
): RarityInfo {
  const safeFavs = Number.isFinite(favorites) && favorites > 0 ? Math.floor(favorites) : 0;
  const safeMediaPop =
    typeof mediaPopularity === 'number' && Number.isFinite(mediaPopularity) && mediaPopularity > 0
      ? Math.floor(mediaPopularity)
      : 0;

  const communityScore = Math.round(safeFavs * getFranchiseVisibilityMultiplier(safeMediaPop));

  let rarity: GachaRarity;
  if (communityScore >= 14_000 && safeFavs >= 9_000) rarity = GachaRarity.Mitico;
  else if (communityScore >= 5_000) rarity = GachaRarity.Legendario;
  else if (communityScore >= 1_600) rarity = GachaRarity.Epico;
  else if (communityScore >= 500) rarity = GachaRarity.Raro;
  else rarity = GachaRarity.Comun;

  // Protagonists / main characters of any anime or manga are at least Legendario
  if (role === 'MAIN' && rarityRank(rarity) < rarityRank(GachaRarity.Legendario)) {
    rarity = GachaRarity.Legendario;
  }

  // Named characters of blockbuster franchises are never "Común"
  if (safeMediaPop >= 400_000 && safeFavs >= 100 && rarity === GachaRarity.Comun) {
    rarity = GachaRarity.Raro;
  }

  return RARITY_TABLE[rarity];
}

export function getRarityInfo(key: string): RarityInfo {
  const normalized = key.trim().toLowerCase() as GachaRarity;
  return RARITY_TABLE[normalized] ?? RARITY_TABLE.comun;
}

export function parseRarityFilter(raw: string): GachaRarity | null {
  const normalized = raw
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  switch (normalized) {
    case 'comun':
    case 'comunes':
      return GachaRarity.Comun;
    case 'raro':
    case 'raros':
      return GachaRarity.Raro;
    case 'epico':
    case 'epicos':
      return GachaRarity.Epico;
    case 'legendario':
    case 'legendarios':
      return GachaRarity.Legendario;
    case 'mitico':
    case 'miticos':
      return GachaRarity.Mitico;
    default:
      return null;
  }
}

export function formatDurationCompact(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/**
 * Anti-SSRF validator for card artwork URLs from official AniList, legacy MAL,
 * and allowlisted Gacha Game CDNs resolving strictly to public IPs only.
 */
export async function validateCardImageUrl(
  rawUrl: string,
  dnsResolver?: DnsResolver,
): Promise<string> {
  return validateAllowedHostHttpsUrl(rawUrl, ALLOWED_CARD_IMAGE_HOSTS, dnsResolver);
}

function isUsableAniListImageUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (!rawUrl.startsWith('https://s4.anilist.co/')) return false;
  const lower = rawUrl.toLowerCase();
  if (lower.includes('/default.jpg') || lower.includes('/default.png')) {
    return false;
  }
  return true;
}

interface AniListMediaNode {
  popularity?: number;
  title?: { romaji?: string; english?: string };
}

interface AniListCharacterItem {
  id?: number;
  name?: { full?: string };
  favourites?: number;
  image?: { large?: string };
  media?: {
    edges?: Array<{ characterRole?: string; node?: AniListMediaNode }>;
    nodes?: AniListMediaNode[];
  };
}

/**
 * Shared GraphQL selection for every AniList character query so roll, search and refresh
 * all rate a character identically (favourites + top-3 franchises + MAIN role).
 */
const ANILIST_CHARACTER_FIELDS = `
  id
  name { full }
  favourites
  image { large }
  media(perPage: 3, sort: POPULARITY_DESC) {
    edges { characterRole node { popularity title { romaji english } } }
  }
`;

/**
 * Extracts the biggest franchise popularity, its title, and whether the character is a
 * protagonist / main character (role MAIN) in any of their 3 most popular works.
 */
function extractAniListMediaInfo(item: AniListCharacterItem): {
  popularity: number;
  title: string | null;
  isMain: boolean;
} {
  const edges = Array.isArray(item.media?.edges) ? item.media.edges : [];
  const nodes: AniListMediaNode[] =
    edges.length > 0
      ? edges.map((e) => e.node ?? {})
      : Array.isArray(item.media?.nodes)
        ? item.media.nodes
        : [];

  let popularity = 0;
  for (const n of nodes) {
    if (typeof n.popularity === 'number' && Number.isFinite(n.popularity)) {
      popularity = Math.max(popularity, Math.trunc(n.popularity));
    }
  }
  const first = nodes[0];
  const title = first?.title?.romaji?.trim() || first?.title?.english?.trim() || null;
  const isMain = edges.some((e) => e.characterRole === 'MAIN');
  return { popularity, title, isMain };
}

function buildAniListCard(
  item: AniListCharacterItem,
  now: number,
  overrides?: { animeTitle?: string | null; fallbackPopularity?: number; role?: string | null },
): GachaCardCacheRecord | null {
  const rawId = typeof item.id === 'number' ? Math.trunc(item.id) : 0;
  const name = typeof item.name?.full === 'string' ? item.name.full.trim() : '';
  const imageUrl = item.image?.large;
  if (rawId <= 0 || !name || !isUsableAniListImageUrl(imageUrl)) {
    return null;
  }
  const favourites =
    typeof item.favourites === 'number' && Number.isFinite(item.favourites)
      ? Math.max(0, Math.trunc(item.favourites))
      : 0;
  const info = extractAniListMediaInfo(item);
  const popularity = Math.max(info.popularity, overrides?.fallbackPopularity ?? 0);
  const isMain = info.isMain || overrides?.role === 'MAIN';
  const rarity = calculateRarityFromFavorites(favourites, popularity, isMain ? 'MAIN' : null);
  const title = overrides?.animeTitle ?? info.title;

  return {
    malId: ANILIST_ID_OFFSET + rawId,
    name: name.slice(0, 100),
    animeTitle: title ? title.slice(0, 120) : null,
    imageUrl,
    favorites: favourites,
    rarity: rarity.key,
    value: rarity.value,
    cachedAt: now,
  };
}

export const GACHA_RARITY_REFRESH_KEY = 'gacha_rarity_refresh_v4';

export interface ActiveDropView {
  messageId: string;
  chatId: string;
  card: GachaCardCacheRecord;
  rollerPhone: string;
  createdAt: number;
  rollerProtectedUntil: number;
  expiresAt: number;
  isProtectedForClaimer: boolean;
}

interface PendingDrop {
  messageId: string;
  chatId: string;
  card: GachaCardCacheRecord;
  rollerPhone: string;
  createdAt: number;
  rollerProtectedUntil: number;
  expiresAt: number;
  claimed: boolean;
}

export interface PendingTradeProposal {
  chatId: string;
  proposerPhone: string;
  targetPhone: string;
  proposerCard: UserCardRecord;
  targetCard: UserCardRecord;
  createdAt: number;
  expiresAt: number;
}

export interface PendingPlayerSale {
  chatId: string;
  sellerPhone: string;
  buyerPhone: string;
  card: UserCardRecord;
  price: number;
  createdAt: number;
  expiresAt: number;
}

export type RollOutcome =
  | {
      status: 'rolled';
      card: GachaCardCacheRecord;
      imageBuffer: Buffer;
      rollsLeft: number;
      nextResetInMs: number;
    }
  | {
      status: 'no_rolls';
      nextResetInMs: number;
    };

export type ClaimOutcome =
  | { status: 'claimed'; card: GachaCardCacheRecord; cardId: number }
  | { status: 'not_found' }
  | { status: 'expired' }
  | { status: 'already_claimed' }
  | { status: 'already_owned_in_group' }
  | { status: 'roller_protected'; retryAfterSeconds: number }
  | { status: 'cooldown'; retryAfterMs: number };

export type PaidClaimOutcome =
  | { status: 'claimed'; card: GachaCardCacheRecord; cardId: number; remainingCoins: number; cost: number }
  | { status: 'not_found' }
  | { status: 'expired' }
  | { status: 'already_claimed' }
  | { status: 'already_owned_in_group' }
  | { status: 'roller_protected'; retryAfterSeconds: number }
  | { status: 'insufficient_coins'; currentCoins: number; cost: number };

export interface SeriesCharacterStatus {
  card: GachaCardCacheRecord;
  ownerPhone: string | null;
}

export interface SeriesSearchResult {
  found: true;
  mediaType: 'ANIME' | 'MANGA' | 'GAME';
  titleRomaji: string;
  titleEnglish: string | null;
  popularity: number;
  totalCharacters: number;
  characters: SeriesCharacterStatus[];
}

export type SeriesSearchOutcome = SeriesSearchResult | { found: false; query: string };

export interface CooldownStatus {
  rollsLeft: number;
  maxRolls: number;
  rollResetInMs: number;
  claimReady: boolean;
  claimRetryAfterMs: number;
  dailyReady: boolean;
  dailyResetInMs: number;
  coins: number;
  noCdMode: boolean;
}

export type DailyClaimOutcome =
  | {
      status: 'claimed';
      rewardCoins: number;
      newCoins: number;
      tierLabel: string;
      tierEmoji: string;
      missionText: string;
      nextResetInMs: number;
    }
  | {
      status: 'already_claimed';
      currentCoins: number;
      nextResetInMs: number;
    };

export type ProposeTradeOutcome =
  | { status: 'proposed'; trade: PendingTradeProposal }
  | { status: 'self_trade' }
  | { status: 'proposer_card_not_found' }
  | { status: 'target_card_not_found' };

export type AcceptTradeOutcome =
  | { status: 'accepted'; trade: PendingTradeProposal }
  | { status: 'no_pending_trade' }
  | { status: 'expired' }
  | { status: 'cards_changed' };

export type ProposeSaleOutcome =
  | { status: 'proposed'; sale: PendingPlayerSale }
  | { status: 'self_sale' }
  | { status: 'card_not_found' }
  | { status: 'invalid_price'; maxPrice: number }
  | { status: 'price_too_high'; baseValue: number; maxPrice: number }
  | { status: 'buyer_insufficient_coins'; buyerCoins: number; price: number };

export type AcceptSaleOutcome =
  | { status: 'completed'; sale: PendingPlayerSale; buyerNewCoins: number; sellerNewCoins: number }
  | { status: 'no_pending_sale' }
  | { status: 'expired' }
  | { status: 'card_changed' }
  | { status: 'insufficient_coins'; buyerCoins: number; price: number };

export interface InventoryItem {
  slot: number;
  card: UserCardRecord;
}

export interface InventorySnapshot {
  totalCards: number;
  coins: number;
  items: InventoryItem[];
}

export interface GachaServiceOptions {
  db: BotDatabase;
  logger: Logger;
  fetchFn?: typeof fetch;
  dnsResolver?: DnsResolver;
  now?: () => number;
  randomIntFn?: (min: number, maxExclusive: number) => number;
  apiMinIntervalMs?: number;
}

export class GachaService {
  private readonly db: BotDatabase;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly dnsResolver?: DnsResolver;
  private readonly now: () => number;
  private readonly randomIntFn: (min: number, maxExclusive: number) => number;
  private readonly apiMinIntervalMs: number;

  private readonly pendingDrops = new Map<string, PendingDrop>();
  private readonly pendingTrades = new Map<string, PendingTradeProposal>();
  private readonly pendingSales = new Map<string, PendingPlayerSale>();
  private readonly gamesCatalog: GachaGamesCatalog;

  // Serialized rate limiter for AniList GraphQL API (comfortably below 90 req/min)
  private apiQueue: Promise<void> = Promise.resolve();
  private lastApiRequestAt = 0;

  constructor(options: GachaServiceOptions) {
    this.db = options.db;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => Date.now());
    this.randomIntFn = options.randomIntFn ?? ((min, max) => randomInt(min, max));
    this.apiMinIntervalMs = options.apiMinIntervalMs ?? ANILIST_MIN_INTERVAL_MS;
    this.gamesCatalog = new GachaGamesCatalog({
      logger: this.logger,
      fetchFn: this.fetchFn,
      dnsResolver: this.dnsResolver,
      now: this.now,
    });
  }

  isNoCdMode(): boolean {
    return this.db.isGachaNoCdEnabled();
  }

  setNoCdMode(enabled: boolean): void {
    this.db.setGachaNoCdEnabled(enabled, this.now());
  }

  /**
   * Executes `.r` for a registered user inside a specific group:
   * enforces 3 rolls / 15m per group (bypassed when admin No-CD test mode is ON),
   * guarantees rolled characters are NOT already owned in this group,
   * downloads image strictly in memory (`Buffer`), and refunds on transient failure.
   */
  async rollCard(
    chatId: string,
    userPhone: string,
    excludeMalIds?: ReadonlySet<number>,
  ): Promise<RollOutcome> {
    const canonicalPhone = normalizeCanonicalUserId(userPhone);
    const now = this.now();
    this.pruneExpiredState(now);
    const noCd = this.isNoCdMode();

    let rollsLeft = GACHA_MAX_ROLLS;
    let nextResetInMs = 0;

    if (!noCd) {
      const rollSlot = this.db.consumeGachaRollAtomically(
        chatId,
        canonicalPhone,
        GACHA_MAX_ROLLS,
        GACHA_ROLL_WINDOW_MS,
        now,
      );
      if (!rollSlot.ok) {
        return { status: 'no_rolls', nextResetInMs: rollSlot.nextResetInMs };
      }
      rollsLeft = rollSlot.rollsLeft;
      nextResetInMs = rollSlot.nextResetInMs;
    }

    try {
      const triedIds = new Set<number>(excludeMalIds ?? []);
      let lastErr: unknown;
      for (let imgAttempt = 0; imgAttempt < 2; imgAttempt += 1) {
        const card = await this.pickRandomUnownedCharacterCard(chatId, triedIds);
        triedIds.add(card.malId);
        try {
          const imageBuffer = await this.downloadCardImage(card.imageUrl);
          return {
            status: 'rolled',
            card,
            imageBuffer,
            rollsLeft,
            nextResetInMs,
          };
        } catch (imgErr) {
          lastErr = imgErr;
        }
      }
      throw lastErr;
    } catch (err) {
      if (!noCd) {
        this.db.refundGachaRoll(chatId, canonicalPhone, GACHA_MAX_ROLLS);
      }
      throw err;
    }
  }

  getCooldownStatus(chatId: string, userPhone: string): CooldownStatus {
    const canonical = normalizeCanonicalUserId(userPhone);
    const now = this.now();
    const state = this.db.getUserGachaState(chatId, canonical, GACHA_MAX_ROLLS);
    const noCdMode = this.isNoCdMode();
    const dailyCycle = getVenezuelaDailyCycleInfo(now);
    const dailyReady = state.lastDailyKey !== dailyCycle.cycleKey;

    if (noCdMode) {
      return {
        rollsLeft: GACHA_MAX_ROLLS,
        maxRolls: GACHA_MAX_ROLLS,
        rollResetInMs: 0,
        claimReady: true,
        claimRetryAfterMs: 0,
        dailyReady,
        dailyResetInMs: dailyReady ? 0 : dailyCycle.nextResetInMs,
        coins: state.coins,
        noCdMode: true,
      };
    }

    let rollsLeft = Math.min(state.rollsLeft, GACHA_MAX_ROLLS);
    let rollResetInMs = 0;
    if (state.lastRollReset === 0 || now - state.lastRollReset >= GACHA_ROLL_WINDOW_MS) {
      rollsLeft = GACHA_MAX_ROLLS;
      rollResetInMs = 0;
    } else if (rollsLeft < GACHA_MAX_ROLLS) {
      rollResetInMs = Math.max(0, GACHA_ROLL_WINDOW_MS - (now - state.lastRollReset));
    }

    let claimReady = true;
    let claimRetryAfterMs = 0;
    if (state.lastClaimAt > 0 && now - state.lastClaimAt < GACHA_CLAIM_COOLDOWN_MS) {
      claimReady = false;
      claimRetryAfterMs = Math.max(0, GACHA_CLAIM_COOLDOWN_MS - (now - state.lastClaimAt));
    }

    return {
      rollsLeft,
      maxRolls: GACHA_MAX_ROLLS,
      rollResetInMs,
      claimReady,
      claimRetryAfterMs,
      dailyReady,
      dailyResetInMs: dailyReady ? 0 : dailyCycle.nextResetInMs,
      coins: state.coins,
      noCdMode: false,
    };
  }

  claimDailyMission(chatId: string, userPhone: string): DailyClaimOutcome {
    const canonical = normalizeCanonicalUserId(userPhone);
    const now = this.now();
    const { cycleKey, nextResetInMs } = getVenezuelaDailyCycleInfo(now);
    const rolled = rollDailyRewardCoins(this.randomIntFn);

    const res = this.db.claimDailyRewardAtomically({
      chatId,
      userPhone: canonical,
      cycleKey,
      rewardCoins: rolled.coins,
      maxRolls: GACHA_MAX_ROLLS,
    });

    if (res.status === 'already_claimed') {
      return {
        status: 'already_claimed',
        currentCoins: res.currentCoins,
        nextResetInMs,
      };
    }

    const missionText =
      DAILY_MISSION_PROMPTS[this.randomIntFn(0, DAILY_MISSION_PROMPTS.length)] ??
      DAILY_MISSION_PROMPTS[0]!;

    return {
      status: 'claimed',
      rewardCoins: res.rewardCoins,
      newCoins: res.newCoins,
      tierLabel: rolled.tierLabel,
      tierEmoji: rolled.tierEmoji,
      missionText,
      nextResetInMs,
    };
  }

  registerActiveDrop(params: {
    messageId: string;
    chatId: string;
    card: GachaCardCacheRecord;
    rollerPhone: string;
  }): void {
    const now = this.now();
    this.pruneExpiredState(now);
    const canonicalRoller = normalizeCanonicalUserId(params.rollerPhone);

    this.pendingDrops.set(params.messageId, {
      messageId: params.messageId,
      chatId: params.chatId,
      card: params.card,
      rollerPhone: canonicalRoller,
      createdAt: now,
      rollerProtectedUntil: now + GACHA_ROLLER_PROTECTION_MS,
      expiresAt: now + GACHA_DROP_EXPIRY_MS,
      claimed: false,
    });

    while (this.pendingDrops.size > MAX_PENDING_DROPS) {
      const oldestKey = this.pendingDrops.keys().next().value;
      if (!oldestKey) break;
      this.pendingDrops.delete(oldestKey);
    }
  }

  /**
   * Lists all active (unclaimed, non-expired) drops in a group, newest first.
   */
  listActiveDropsInChat(chatId: string, forClaimerPhone?: string): ActiveDropView[] {
    const now = this.now();
    this.pruneExpiredState(now);
    const canonicalClaimer = forClaimerPhone ? normalizeCanonicalUserId(forClaimerPhone) : null;
    const result: ActiveDropView[] = [];
    for (const drop of this.pendingDrops.values()) {
      if (drop.chatId !== chatId || drop.claimed || now > drop.expiresAt) {
        continue;
      }
      const isProtectedForClaimer = Boolean(
        canonicalClaimer &&
          now < drop.rollerProtectedUntil &&
          canonicalClaimer !== drop.rollerPhone,
      );
      result.push({
        messageId: drop.messageId,
        chatId: drop.chatId,
        card: drop.card,
        rollerPhone: drop.rollerPhone,
        createdAt: drop.createdAt,
        rollerProtectedUntil: drop.rollerProtectedUntil,
        expiresAt: drop.expiresAt,
        isProtectedForClaimer,
      });
    }
    return result.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Returns the newest unclaimed drop in `chatId` that `claimerPhone` can currently claim
   * (either rolled by `claimerPhone` or already past the 2-minute roller protection).
   */
  getLatestClaimableDrop(chatId: string, claimerPhone: string): ActiveDropView | null {
    const active = this.listActiveDropsInChat(chatId, claimerPhone);
    return active.find((d) => !d.isProtectedForClaimer) ?? null;
  }

  getPendingTradeFor(chatId: string, acceptorPhone: string): PendingTradeProposal | null {
    const now = this.now();
    this.pruneExpiredState(now);
    const key = `${chatId}:${normalizeCanonicalUserId(acceptorPhone)}`;
    const trade = this.pendingTrades.get(key);
    if (!trade || now > trade.expiresAt) return null;
    return trade;
  }

  getPendingSaleFor(chatId: string, buyerPhone: string): PendingPlayerSale | null {
    const now = this.now();
    this.pruneExpiredState(now);
    const key = `${chatId}:${normalizeCanonicalUserId(buyerPhone)}`;
    const sale = this.pendingSales.get(key);
    if (!sale || now > sale.expiresAt) return null;
    return sale;
  }

  /**
   * Executes `.c` atomically:
   * - Validates drop existence, chat match, 2-minute expiry, and 15-second roller protection
   * - Uses a synchronous SQLite `BEGIN IMMEDIATE` transaction + in-memory claim lock
   *   so two concurrent claims can NEVER award the same card twice.
   */
  claimDrop(params: {
    messageId: string;
    chatId: string;
    claimerPhone: string;
  }): ClaimOutcome {
    const now = this.now();
    const canonicalClaimer = normalizeCanonicalUserId(params.claimerPhone);
    const drop = this.pendingDrops.get(params.messageId);

    if (!drop || drop.chatId !== params.chatId) {
      return { status: 'not_found' };
    }

    if (drop.claimed) {
      return { status: 'already_claimed' };
    }

    if (now > drop.expiresAt) {
      this.pendingDrops.delete(params.messageId);
      return { status: 'expired' };
    }

    if (now < drop.rollerProtectedUntil && canonicalClaimer !== drop.rollerPhone) {
      const retryAfterSeconds = Math.max(1, Math.ceil((drop.rollerProtectedUntil - now) / 1000));
      return { status: 'roller_protected', retryAfterSeconds };
    }

    const tx = this.db.claimGachaCardAtomically({
      userPhone: canonicalClaimer,
      malId: drop.card.malId,
      chatId: params.chatId,
      claimCooldownMs: this.isNoCdMode() ? 0 : GACHA_CLAIM_COOLDOWN_MS,
      maxRolls: GACHA_MAX_ROLLS,
      now,
      canClaimDrop: () => !drop.claimed && this.now() <= drop.expiresAt,
      markDropClaimed: () => {
        drop.claimed = true;
      },
    });

    if (tx.status === 'already_claimed') {
      return { status: 'already_claimed' };
    }
    if (tx.status === 'already_owned_in_group') {
      drop.claimed = true;
      return { status: 'already_owned_in_group' };
    }
    if (tx.status === 'cooldown') {
      return { status: 'cooldown', retryAfterMs: tx.retryAfterMs };
    }

    // Keep the claimed tombstone briefly (until drop expiry) so late responders get "already_claimed"
    return { status: 'claimed', card: drop.card, cardId: tx.cardId };
  }

  /**
   * Executes `.cpay` atomically: claims an active card drop WITHOUT cooldown by spending 500 coins.
   * Respects 2-minute roller protection for other players, 30-minute expiry, and no-repeat per group.
   */
  claimDropPaid(params: {
    messageId: string;
    chatId: string;
    claimerPhone: string;
    costCoins?: number;
  }): PaidClaimOutcome {
    const now = this.now();
    const cost = params.costCoins ?? GACHA_CPAY_COST;
    const canonicalClaimer = normalizeCanonicalUserId(params.claimerPhone);
    const drop = this.pendingDrops.get(params.messageId);

    if (!drop || drop.chatId !== params.chatId) {
      return { status: 'not_found' };
    }
    if (drop.claimed) {
      return { status: 'already_claimed' };
    }
    if (now > drop.expiresAt) {
      this.pendingDrops.delete(params.messageId);
      return { status: 'expired' };
    }
    if (now < drop.rollerProtectedUntil && canonicalClaimer !== drop.rollerPhone) {
      const retryAfterSeconds = Math.max(1, Math.ceil((drop.rollerProtectedUntil - now) / 1000));
      return { status: 'roller_protected', retryAfterSeconds };
    }

    const tx = this.db.claimGachaCardWithCoinsAtomically({
      userPhone: canonicalClaimer,
      malId: drop.card.malId,
      chatId: params.chatId,
      costCoins: cost,
      maxRolls: GACHA_MAX_ROLLS,
      now,
      canClaimDrop: () => !drop.claimed && this.now() <= drop.expiresAt,
      markDropClaimed: () => {
        drop.claimed = true;
      },
    });

    if (tx.status === 'already_claimed') {
      return { status: 'already_claimed' };
    }
    if (tx.status === 'already_owned_in_group') {
      drop.claimed = true;
      return { status: 'already_owned_in_group' };
    }
    if (tx.status === 'insufficient_coins') {
      return { status: 'insufficient_coins', currentCoins: tx.currentCoins, cost: tx.cost };
    }

    return {
      status: 'claimed',
      card: drop.card,
      cardId: tx.cardId,
      remainingCoins: tx.remainingCoins,
      cost,
    };
  }

  /**
   * Searches Anime, Manga (AniList), and live Gacha Games (HSR, Genshin, WuWa, ZZZ,
   * Blue Archive, FGO, Uma Musume) by name or fandom alias, caches characters in SQLite,
   * and annotates each character with whether it is FREE or OWNED in `chatId`.
   */
  async searchSeriesCharacters(
    chatId: string,
    rawQuery: string,
    preferredType?: 'ANIME' | 'MANGA' | 'GAME',
  ): Promise<SeriesSearchOutcome> {
    const cleanRaw = rawQuery.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanRaw) {
      return { found: false, query: '' };
    }

    // 1. Live Gacha Games catalog (checked first for GAME or direct gacha-game queries like "honkai star rail", "hsr", "genshin", "wuwa", etc.)
    const matchedGame = resolveGachaGameByQuery(cleanRaw);
    if (matchedGame && preferredType !== 'MANGA') {
      const roster = await this.gamesCatalog.getGameRoster(matchedGame.id);
      if (roster.length > 0) {
        this.db.upsertGachaCardsBatch(roster);
        const displayLimit = 30;
        const shown = roster.slice(0, displayLimit);
        const ownersMap = this.db.getCardOwnersMapInChat(
          chatId,
          shown.map((c) => c.malId),
        );
        return {
          found: true,
          mediaType: 'GAME',
          titleRomaji: matchedGame.title,
          titleEnglish: null,
          popularity: roster.length * 5_000,
          totalCharacters: roster.length,
          characters: shown.map((card) => ({
            card,
            ownerPhone: ownersMap.get(card.malId) ?? null,
          })),
        };
      }
      if (preferredType === 'GAME') {
        throw new AppError(
          'GACHA_GAME_FETCH_FAILED',
          `Live roster fetch failed for ${matchedGame.title}`,
          `⚠️ No pude descargar la lista actualizada de *${matchedGame.title}* en este momento. Intenta de nuevo.`,
        );
      }
    }

    if (preferredType === 'GAME') {
      return { found: false, query: cleanRaw };
    }

    const normalizedQuery = normalizeSeriesSearchQuery(cleanRaw);
    if (!normalizedQuery) {
      return { found: false, query: '' };
    }

    const url = await validateAllowedHostHttpsUrl(
      ANILIST_GRAPHQL_URL,
      ALLOWED_ANILIST_API_HOSTS,
      this.dnsResolver,
    );

    const query = `query ($search: String!, $type: MediaType) {
      Media(search: $search, type: $type, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
        id
        type
        popularity
        title { romaji english }
        characters(sort: [ROLE, FAVOURITES_DESC], perPage: 25) {
          edges {
            role
            node { ${ANILIST_CHARACTER_FIELDS} }
          }
        }
      }
    }`;

    interface MediaSearchPayload {
      data?: {
        Media?: {
          id?: number;
          type?: 'ANIME' | 'MANGA';
          popularity?: number;
          title?: { romaji?: string; english?: string };
          characters?: {
            edges?: Array<{ role?: string; node?: AniListCharacterItem }>;
            nodes?: AniListCharacterItem[];
          };
        } | null;
      };
    }

    let payload: MediaSearchPayload;
    try {
      payload = await this.enqueueAniListGraphql<MediaSearchPayload>(url, query, {
        search: normalizedQuery,
        type: preferredType ?? null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('HTTP 404')) {
        return { found: false, query: normalizedQuery };
      }
      throw new AppError(
        'GACHA_SERIES_SEARCH_FAILED',
        `AniList series search failed: ${msg}`,
        '⚠️ No pude consultar AniList en este momento para buscar esa obra. Intenta otra vez.',
      );
    }

    const media = payload?.data?.Media;
    if (!media || !media.title) {
      return { found: false, query: normalizedQuery };
    }

    const titleRomaji = media.title.romaji?.trim() || media.title.english?.trim() || normalizedQuery;
    const titleEnglish =
      media.title.english?.trim() &&
      media.title.english.trim().toLowerCase() !== titleRomaji.toLowerCase()
        ? media.title.english.trim()
        : null;
    const popularity = typeof media.popularity === 'number' ? Math.max(0, Math.trunc(media.popularity)) : 0;
    const rawEdges: Array<{ role?: string; node?: AniListCharacterItem }> = Array.isArray(
      media.characters?.edges,
    )
      ? media.characters.edges
      : Array.isArray(media.characters?.nodes)
        ? media.characters.nodes.map((node) => ({ node }))
        : [];
    const now = this.now();

    const cards: GachaCardCacheRecord[] = [];
    const seenIds = new Set<number>();
    for (const edge of rawEdges) {
      if (!edge.node) continue;
      const card = buildAniListCard(edge.node, now, {
        animeTitle: titleRomaji,
        fallbackPopularity: popularity,
        role: edge.role ?? null,
      });
      if (!card || seenIds.has(card.malId)) continue;
      seenIds.add(card.malId);
      cards.push(card);
    }
    // Show protagonists & the most loved characters first
    cards.sort(
      (a, b) => rarityRank(b.rarity) - rarityRank(a.rarity) || b.favorites - a.favorites,
    );

    if (cards.length > 0) {
      this.db.upsertGachaCardsBatch(cards);
    }

    const ownersMap = this.db.getCardOwnersMapInChat(
      chatId,
      cards.map((c) => c.malId),
    );

    return {
      found: true,
      mediaType: media.type === 'MANGA' ? 'MANGA' : 'ANIME',
      titleRomaji,
      titleEnglish,
      popularity,
      totalCharacters: cards.length,
      characters: cards.map((card) => ({
        card,
        ownerPhone: ownersMap.get(card.malId) ?? null,
      })),
    };
  }

  getInventory(chatId: string, userPhone: string, rarityFilter?: GachaRarity): InventorySnapshot {
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(chatId, canonical);
    const state = this.db.getUserGachaState(chatId, canonical, GACHA_MAX_ROLLS);

    const indexed: InventoryItem[] = [];
    for (let i = 0; i < allCards.length; i += 1) {
      const card = allCards[i]!;
      if (!rarityFilter || card.rarity === rarityFilter) {
        indexed.push({ slot: i + 1, card });
      }
    }

    return {
      totalCards: allCards.length,
      coins: state.coins,
      items: indexed,
    };
  }

  async getCardForDisplay(
    chatId: string,
    userPhone: string,
    slotNumber: number,
  ): Promise<{ slot: number; card: UserCardRecord; imageBuffer: Buffer } | null> {
    if (!Number.isInteger(slotNumber) || slotNumber < 1) {
      return null;
    }
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(chatId, canonical);
    const card = allCards[slotNumber - 1];
    if (!card) {
      return null;
    }
    const imageBuffer = await this.downloadCardImage(card.imageUrl);
    return { slot: slotNumber, card, imageBuffer };
  }

  sellCard(
    chatId: string,
    userPhone: string,
    slotNumber: number,
  ): { status: 'sold'; card: UserCardRecord; newCoins: number } | { status: 'not_found' } {
    if (!Number.isInteger(slotNumber) || slotNumber < 1) {
      return { status: 'not_found' };
    }
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(chatId, canonical);
    const card = allCards[slotNumber - 1];
    if (!card) {
      return { status: 'not_found' };
    }
    return this.db.sellUserCardAtomically(chatId, canonical, card.id, GACHA_MAX_ROLLS);
  }

  proposeTrade(params: {
    chatId: string;
    proposerPhone: string;
    targetPhone: string;
    proposerSlot: number;
    targetSlot: number;
  }): ProposeTradeOutcome {
    const now = this.now();
    this.pruneExpiredState(now);

    const proposer = normalizeCanonicalUserId(params.proposerPhone);
    const target = normalizeCanonicalUserId(params.targetPhone);

    if (proposer === target) {
      return { status: 'self_trade' };
    }

    const proposerCards = this.db.listUserCards(params.chatId, proposer);
    const proposerCard = proposerCards[params.proposerSlot - 1];
    if (!proposerCard) {
      return { status: 'proposer_card_not_found' };
    }

    const targetCards = this.db.listUserCards(params.chatId, target);
    const targetCard = targetCards[params.targetSlot - 1];
    if (!targetCard) {
      return { status: 'target_card_not_found' };
    }

    const trade: PendingTradeProposal = {
      chatId: params.chatId,
      proposerPhone: proposer,
      targetPhone: target,
      proposerCard,
      targetCard,
      createdAt: now,
      expiresAt: now + GACHA_TRADE_EXPIRY_MS,
    };

    const key = `${params.chatId}:${target}`;
    this.pendingTrades.set(key, trade);

    while (this.pendingTrades.size > MAX_PENDING_TRADES) {
      const oldestKey = this.pendingTrades.keys().next().value;
      if (!oldestKey) break;
      this.pendingTrades.delete(oldestKey);
    }

    return { status: 'proposed', trade };
  }

  acceptTrade(params: { chatId: string; acceptorPhone: string }): AcceptTradeOutcome {
    const now = this.now();
    const acceptor = normalizeCanonicalUserId(params.acceptorPhone);
    const key = `${params.chatId}:${acceptor}`;
    const trade = this.pendingTrades.get(key);

    if (!trade) {
      return { status: 'no_pending_trade' };
    }

    this.pendingTrades.delete(key);

    if (now > trade.expiresAt) {
      return { status: 'expired' };
    }

    const swapped = this.db.swapUserCardsAtomically(
      params.chatId,
      trade.proposerPhone,
      trade.proposerCard.id,
      trade.targetPhone,
      trade.targetCard.id,
    );
    if (swapped.status !== 'traded') {
      return { status: 'cards_changed' };
    }

    return { status: 'accepted', trade };
  }

  hasPendingTrade(chatId: string, userPhone: string): boolean {
    const canonical = normalizeCanonicalUserId(userPhone);
    const trade = this.pendingTrades.get(`${chatId}:${canonical}`);
    return Boolean(trade && this.now() <= trade.expiresAt);
  }

  declineTrade(chatId: string, acceptorPhone: string): boolean {
    const canonical = normalizeCanonicalUserId(acceptorPhone);
    return this.pendingTrades.delete(`${chatId}:${canonical}`);
  }

  hasPendingSale(chatId: string, buyerPhone: string): boolean {
    const canonical = normalizeCanonicalUserId(buyerPhone);
    const sale = this.pendingSales.get(`${chatId}:${canonical}`);
    return Boolean(sale && this.now() <= sale.expiresAt);
  }

  declineCardSale(chatId: string, buyerPhone: string): boolean {
    const canonical = normalizeCanonicalUserId(buyerPhone);
    return this.pendingSales.delete(`${chatId}:${canonical}`);
  }

  proposeCardSale(params: {
    chatId: string;
    sellerPhone: string;
    buyerPhone: string;
    sellerSlot: number;
    price: number;
  }): ProposeSaleOutcome {
    const now = this.now();
    this.pruneExpiredState(now);

    const seller = normalizeCanonicalUserId(params.sellerPhone);
    const buyer = normalizeCanonicalUserId(params.buyerPhone);

    if (seller === buyer) {
      return { status: 'self_sale' };
    }

    const sellerCards = this.db.listUserCards(params.chatId, seller);
    const card = sellerCards[params.sellerSlot - 1];
    if (!card) {
      return { status: 'card_not_found' };
    }

    const maxPrice = getMaxPlayerSalePrice(card.value);
    if (!Number.isInteger(params.price) || params.price < 1) {
      return { status: 'invalid_price', maxPrice };
    }
    if (params.price > maxPrice) {
      return { status: 'price_too_high', baseValue: card.value, maxPrice };
    }

    const buyerState = this.db.getUserGachaState(params.chatId, buyer, GACHA_MAX_ROLLS);
    if (buyerState.coins < params.price) {
      return {
        status: 'buyer_insufficient_coins',
        buyerCoins: buyerState.coins,
        price: params.price,
      };
    }

    const sale: PendingPlayerSale = {
      chatId: params.chatId,
      sellerPhone: seller,
      buyerPhone: buyer,
      card,
      price: params.price,
      createdAt: now,
      expiresAt: now + GACHA_SALE_EXPIRY_MS,
    };

    const key = `${params.chatId}:${buyer}`;
    this.pendingSales.set(key, sale);

    while (this.pendingSales.size > MAX_PENDING_TRADES) {
      const oldestKey = this.pendingSales.keys().next().value;
      if (!oldestKey) break;
      this.pendingSales.delete(oldestKey);
    }

    return { status: 'proposed', sale };
  }

  acceptCardSale(params: { chatId: string; buyerPhone: string }): AcceptSaleOutcome {
    const now = this.now();
    const buyer = normalizeCanonicalUserId(params.buyerPhone);
    const key = `${params.chatId}:${buyer}`;
    const sale = this.pendingSales.get(key);

    if (!sale) {
      return { status: 'no_pending_sale' };
    }

    this.pendingSales.delete(key);

    if (now > sale.expiresAt) {
      return { status: 'expired' };
    }

    const res = this.db.buyUserCardAtomically(
      params.chatId,
      sale.sellerPhone,
      sale.buyerPhone,
      sale.card.id,
      sale.price,
      GACHA_MAX_ROLLS,
    );

    if (res.status === 'invalid_ownership') {
      return { status: 'card_changed' };
    }
    if (res.status === 'insufficient_coins') {
      return { status: 'insufficient_coins', buyerCoins: res.buyerCoins, price: sale.price };
    }

    return {
      status: 'completed',
      sale,
      buyerNewCoins: res.buyerNewCoins,
      sellerNewCoins: res.sellerNewCoins,
    };
  }

  /**
   * Downloads card artwork strictly from allowlisted official CDNs (`cdn.myanimelist.net` / `s4.anilist.co`)
   * into an ephemeral Buffer (zero disk I/O).
   */
  async downloadCardImage(imageUrl: string): Promise<Buffer> {
    const safeUrl = await validateCardImageUrl(imageUrl, this.dnsResolver);

    let res: Response;
    try {
      res = await this.fetchFn(safeUrl, {
        redirect: 'error',
        headers: {
          Accept: 'image/jpeg,image/png,image/webp,*/*;q=0.8',
          'User-Agent': 'Mei-Bot/1.0',
        },
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : 'unknown' },
        'Failed to fetch AniList card image',
      );
      throw new AppError(
        'GACHA_IMAGE_FETCH_FAILED',
        'Could not fetch card image from AniList CDN',
        '⚠️ No pude descargar la imagen del personaje en este momento. Intenta otra vez.',
      );
    }

    if (!res.ok) {
      throw new AppError(
        'GACHA_IMAGE_HTTP_ERROR',
        `Card image CDN returned HTTP ${res.status}`,
        '⚠️ AniList no devolvió la imagen de la carta. Intenta de nuevo.',
      );
    }

    const contentLength = Number.parseInt(res.headers.get('content-length') ?? '0', 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_CARD_IMAGE_BYTES) {
      throw new ValidationError(
        'Card image exceeds size limit',
        '⚠️ La imagen de la carta pesa demasiado.',
      );
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_CARD_IMAGE_BYTES) {
      throw new ValidationError(
        'Invalid card image buffer size',
        '⚠️ La imagen descargada no es válida.',
      );
    }

    const sig = detectMediaSignature(buf);
    if (sig.kind !== 'image') {
      throw new ValidationError(
        'Non-image payload from MAL CDN',
        '⚠️ El archivo recibido no era una imagen válida.',
      );
    }

    return buf;
  }

  private pickWeightedTier(): WeightedGachaTier {
    const roll = this.randomIntFn(0, 100);
    let acc = 0;
    for (const tier of GACHA_WEIGHTED_TIERS) {
      acc += tier.weight;
      if (roll < acc) {
        return tier;
      }
    }
    return GACHA_WEIGHTED_TIERS[2]!;
  }

  /**
   * Picks a card of exactly the rolled rarity; if none is available, the closest LOWER rarity.
   * Never upgrades a roll, so protagonist / franchise floors don't inflate pull odds.
   */
  private pickCardForTier(
    pool: readonly GachaCardCacheRecord[],
    targetRarity: GachaRarity,
    allowLower = true,
  ): GachaCardCacheRecord | null {
    const minRank = allowLower ? 0 : rarityRank(targetRarity);
    for (let r = rarityRank(targetRarity); r >= minRank; r -= 1) {
      const matches = pool.filter((c) => rarityRank(c.rarity) === r);
      if (matches.length > 0) {
        return matches[this.randomIntFn(0, matches.length)] ?? null;
      }
    }
    return null;
  }

  private async pickRandomUnownedCharacterCard(
    chatId: string,
    excludeMalIds?: ReadonlySet<number>,
  ): Promise<GachaCardCacheRecord> {
    const ownedInGroup = this.db.getOwnedMalIdsInChat(chatId);
    if (excludeMalIds) {
      for (const id of excludeMalIds) {
        ownedInGroup.add(id);
      }
    }
    const targetTier = this.pickWeightedTier();
    const unownedInTierCache = this.db.countUnownedCachedGachaCardsByRarity(
      chatId,
      targetTier.rarity,
    );

    let selected: GachaCardCacheRecord | null = null;

    // ~30% chance to pull directly from live Gacha Games (HSR, Genshin, WuWa, ZZZ, Blue Archive, FGO, Uma Musume)
    // while strictly honoring the rolled rarity tier!
    const tryGachaGameFirst = this.randomIntFn(0, 100) < 30;
    if (tryGachaGameFirst && GACHA_GAMES.length > 0) {
      const game = GACHA_GAMES[this.randomIntFn(0, GACHA_GAMES.length)]!;
      try {
        const roster = await this.gamesCatalog.getGameRoster(game.id);
        if (roster.length > 0) {
          this.db.upsertGachaCardsBatch(roster);
          const unowned = roster.filter((c) => !ownedInGroup.has(c.malId));
          selected = this.pickCardForTier(unowned, targetTier.rarity, false);
        }
      } catch (err) {
        this.logger.warn(
          { gameId: game.id, err: err instanceof Error ? err.message : 'unknown' },
          'Gacha game live pull failed; falling back to AniList/cache',
        );
      }
    }

    const shouldQueryRemote = !selected && (unownedInTierCache < 8 || this.randomIntFn(0, 100) < 60);

    if (shouldQueryRemote) {
      let aniListNetworkFailed = false;
      // ~25% of AniList remote rolls pull from recent/trending 2024-2026 anime & manga
      const tryRecentTrending = this.randomIntFn(0, 100) < 25;
      if (tryRecentTrending) {
        try {
          const recentPage = this.randomIntFn(1, 16);
          const recentCards = await this.fetchAniListRecentCharactersPage(recentPage);
          if (recentCards.length > 0) {
            this.db.upsertGachaCardsBatch(recentCards);
            const unowned = recentCards.filter((c) => !ownedInGroup.has(c.malId));
            selected = this.pickCardForTier(unowned, targetTier.rarity, false);
          }
        } catch (err) {
          aniListNetworkFailed = true;
          this.logger.warn(
            { err: err instanceof Error ? err.message : 'unknown' },
            'AniList recent/trending fetch failed; falling back to SQLite cache',
          );
        }
      }

      for (let attempt = 0; attempt < 3 && !selected && !aniListNetworkFailed; attempt += 1) {
        const page = this.randomIntFn(targetTier.minPage, targetTier.maxPage + 1);
        try {
          const aniCards =
            targetTier.rarity === GachaRarity.Comun
              ? await this.fetchAniListSupportingCharactersPage(page)
              : await this.fetchAniListCharactersPage(page);
          if (aniCards.length > 0) {
            this.db.upsertGachaCardsBatch(aniCards);
            const unowned = aniCards.filter((c) => !ownedInGroup.has(c.malId));
            selected = this.pickCardForTier(unowned, targetTier.rarity, attempt === 2);
          }
        } catch (err) {
          this.logger.warn(
            { err: err instanceof Error ? err.message : 'unknown', targetRarity: targetTier.rarity },
            'AniList GraphQL request failed; attempting SQLite unowned cache fallback',
          );
          break;
        }
      }
    }

    // SQLite cache fallback: exact rolled tier first, then lower tiers (never silently upgrade)
    if (!selected) {
      for (let r = rarityRank(targetTier.rarity); r >= 0 && !selected; r -= 1) {
        for (let cacheTry = 0; cacheTry < 3; cacheTry += 1) {
          const cand = this.db.getRandomUnownedCachedGachaCard(chatId, RARITY_ORDER[r], true);
          if (!cand) break;
          if (!excludeMalIds?.has(cand.malId)) {
            selected = cand;
            break;
          }
        }
      }
    }

    // Last resort: any unowned cached card so the roll never fails
    if (!selected) {
      for (let cacheTry = 0; cacheTry < 5; cacheTry += 1) {
        const cand = this.db.getRandomUnownedCachedGachaCard(chatId);
        if (!cand) break;
        selected = cand;
        if (!excludeMalIds?.has(cand.malId)) break;
      }
    }

    if (!selected) {
      throw new AppError(
        'GACHA_NO_UNOWNED_CARDS',
        'No unowned cards available from AniList or cache',
        '⚠️ No pude encontrar una carta nueva disponible ahora mismo (ya tienen todas las de esta página o falló la conexión). Intenta de nuevo (no gastaste tu tirada).',
      );
    }

    return selected;
  }

  private async fetchAniListCharactersPage(page: number): Promise<GachaCardCacheRecord[]> {
    const url = await validateAllowedHostHttpsUrl(
      ANILIST_GRAPHQL_URL,
      ALLOWED_ANILIST_API_HOSTS,
      this.dnsResolver,
    );

    const query = `query ($page: Int!) {
      Page(page: $page, perPage: 25) {
        characters(sort: FAVOURITES_DESC) { ${ANILIST_CHARACTER_FIELDS} }
      }
    }`;

    const payload = await this.enqueueAniListGraphql<{
      data?: { Page?: { characters?: AniListCharacterItem[] } };
    }>(url, query, { page });

    const items = Array.isArray(payload?.data?.Page?.characters)
      ? payload.data.Page.characters
      : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    for (const item of items) {
      const card = buildAniListCard(item, now);
      if (card) cards.push(card);
    }
    return cards;
  }

  /**
   * Supporting cast of mid-size anime/manga (30k–250k members): the genuinely niche characters
   * that make up the "Común" tier now that protagonists are floored at Legendario.
   */
  private async fetchAniListSupportingCharactersPage(page: number): Promise<GachaCardCacheRecord[]> {
    const url = await validateAllowedHostHttpsUrl(
      ANILIST_GRAPHQL_URL,
      ALLOWED_ANILIST_API_HOSTS,
      this.dnsResolver,
    );

    const query = `query ($page: Int!) {
      Page(page: $page, perPage: 5) {
        media(sort: POPULARITY_DESC, popularity_greater: 30000, popularity_lesser: 250000) {
          popularity
          title { romaji english }
          characters(role: SUPPORTING, sort: FAVOURITES_DESC, perPage: 10) {
            edges { role node { ${ANILIST_CHARACTER_FIELDS} } }
          }
        }
      }
    }`;

    interface SupportMediaNode {
      popularity?: number;
      title?: { romaji?: string; english?: string };
      characters?: { edges?: Array<{ role?: string; node?: AniListCharacterItem }> };
    }

    const payload = await this.enqueueAniListGraphql<{
      data?: { Page?: { media?: SupportMediaNode[] } };
    }>(url, query, { page });

    const mediaList = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    const seen = new Set<number>();
    for (const media of mediaList) {
      const mediaPop = typeof media.popularity === 'number' ? media.popularity : 0;
      const mediaTitle = media.title?.romaji?.trim() || media.title?.english?.trim() || null;
      const edges = Array.isArray(media.characters?.edges) ? media.characters.edges : [];
      for (const edge of edges) {
        if (!edge.node) continue;
        const card = buildAniListCard(edge.node, now, {
          animeTitle: mediaTitle,
          fallbackPopularity: mediaPop,
        });
        if (!card || seen.has(card.malId)) continue;
        seen.add(card.malId);
        cards.push(card);
      }
    }
    return cards;
  }

  /**
   * Queries AniList for currently trending & recent (2024–present) Anime & Manga characters
   * so brand-new releases continuously appear in `.r` rolls alongside classic favorites.
   */
  private async fetchAniListRecentCharactersPage(page: number): Promise<GachaCardCacheRecord[]> {
    const url = await validateAllowedHostHttpsUrl(
      ANILIST_GRAPHQL_URL,
      ALLOWED_ANILIST_API_HOSTS,
      this.dnsResolver,
    );

    const query = `query ($page: Int!) {
      Page(page: $page, perPage: 6) {
        media(startDate_greater: 20240101, sort: [TRENDING_DESC, POPULARITY_DESC]) {
          popularity
          title { romaji english }
          characters(sort: [ROLE, FAVOURITES_DESC], perPage: 6) {
            edges { role node { ${ANILIST_CHARACTER_FIELDS} } }
          }
        }
      }
    }`;

    interface RecentMediaNode {
      popularity?: number;
      title?: { romaji?: string; english?: string };
      characters?: { edges?: Array<{ role?: string; node?: AniListCharacterItem }> };
    }

    const payload = await this.enqueueAniListGraphql<{
      data?: { Page?: { media?: RecentMediaNode[] } };
    }>(url, query, { page });

    const mediaList = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    const seen = new Set<number>();

    for (const media of mediaList) {
      const mediaPop = typeof media.popularity === 'number' ? media.popularity : 0;
      const mediaTitle = media.title?.romaji?.trim() || media.title?.english?.trim() || null;
      const edges = Array.isArray(media.characters?.edges) ? media.characters.edges : [];
      for (const edge of edges) {
        if (!edge.node) continue;
        const card = buildAniListCard(edge.node, now, {
          animeTitle: mediaTitle,
          fallbackPopularity: mediaPop,
          role: edge.role ?? null,
        });
        if (!card || seen.has(card.malId)) continue;
        seen.add(card.malId);
        cards.push(card);
      }
    }

    return cards;
  }

  /**
   * One-time background re-rating of every cached card (and therefore every card already
   * owned by players) with the community rarity model + protagonist floor.
   * Runs AniList lookups in batches of 50 through the rate-limited queue and re-syncs
   * every live gacha game roster. Retries on next boot if AniList is unreachable.
   */
  async refreshCachedCardRarities(): Promise<{ updated: number; skipped: boolean }> {
    if (this.db.getSetting(GACHA_RARITY_REFRESH_KEY) === '1') {
      return { updated: 0, skipped: true };
    }

    let updated = 0;

    // 1) Gacha games: re-fetch rosters (re-rated with the new floors) and upsert
    for (const game of GACHA_GAMES) {
      try {
        const roster = await this.gamesCatalog.getGameRoster(game.id, true);
        if (roster.length > 0) {
          this.db.upsertGachaCardsBatch(roster);
          updated += roster.length;
        }
      } catch {
        // Non-fatal; the roster refreshes again on demand
      }
    }

    // 2) AniList characters already in cache (including owned cards)
    const ids = this.db.listCachedGachaCardIdsInRange(ANILIST_ID_OFFSET, 2 * ANILIST_ID_OFFSET);
    const url = await validateAllowedHostHttpsUrl(
      ANILIST_GRAPHQL_URL,
      ALLOWED_ANILIST_API_HOSTS,
      this.dnsResolver,
    );
    const query = `query ($ids: [Int]) {
      Page(page: 1, perPage: 50) {
        characters(id_in: $ids) { ${ANILIST_CHARACTER_FIELDS} }
      }
    }`;

    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50).map((id) => id - ANILIST_ID_OFFSET);
      let payload: { data?: { Page?: { characters?: AniListCharacterItem[] } } };
      try {
        payload = await this.enqueueAniListGraphql(url, query, { ids: batch });
      } catch (err) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : 'unknown', done: i, total: ids.length },
          'Card rarity refresh paused (AniList unreachable); will retry on next start',
        );
        return { updated, skipped: false };
      }
      const items = Array.isArray(payload?.data?.Page?.characters)
        ? payload.data.Page.characters
        : [];
      const now = this.now();
      const cards: GachaCardCacheRecord[] = [];
      for (const item of items) {
        const card = buildAniListCard(item, now);
        if (card) cards.push(card);
      }
      if (cards.length > 0) {
        this.db.upsertGachaCardsBatch(cards);
        updated += cards.length;
      }
    }

    this.db.setSetting(GACHA_RARITY_REFRESH_KEY, '1', this.now());
    this.logger.info({ updated }, 'Community card rarities refreshed');
    return { updated, skipped: false };
  }

  private enqueueAniListGraphql<T>(
    url: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const task = this.apiQueue.then(async (): Promise<T> => {
      const elapsed = this.now() - this.lastApiRequestAt;
      const waitMs = this.apiMinIntervalMs - elapsed;
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      this.lastApiRequestAt = this.now();

      const res = await this.fetchFn(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'Mei-Bot/1.0',
        },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS),
      });

      if (!res.ok) {
        throw new Error(`AniList HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });

    this.apiQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private pruneExpiredState(now: number): void {
    for (const [id, drop] of this.pendingDrops) {
      if (now > drop.expiresAt) {
        this.pendingDrops.delete(id);
      }
    }
    for (const [key, trade] of this.pendingTrades) {
      if (now > trade.expiresAt) {
        this.pendingTrades.delete(key);
      }
    }
    for (const [key, sale] of this.pendingSales) {
      if (now > sale.expiresAt) {
        this.pendingSales.delete(key);
      }
    }
  }
}
