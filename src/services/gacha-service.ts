import { randomInt } from 'node:crypto';
import type { Logger } from 'pino';
import {
  normalizeCanonicalUserId,
  type BotDatabase,
  type GachaCardCacheRecord,
  type UserCardRecord,
} from '../db/database.ts';
import { validateAllowedHostHttpsUrl, type DnsResolver } from '../security/url-validator.ts';
import { AppError, ValidationError } from '../utils/errors.ts';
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

export const GACHA_MAX_ROLLS = 3;
export const GACHA_ROLL_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const GACHA_CLAIM_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
export const GACHA_DROP_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes
export const GACHA_ROLLER_PROTECTION_MS = 15 * 1000; // 15 seconds
export const GACHA_TRADE_EXPIRY_MS = 60 * 1000; // 60 seconds
export const GACHA_SALE_EXPIRY_MS = 60 * 1000; // 60 seconds

/**
 * Maximum allowed P2P sale price: strictly below 3x the card's base coin value
 * (cannot triple the base price).
 */
export function getMaxPlayerSalePrice(baseValue: number): number {
  const safeBase = Number.isFinite(baseValue) && baseValue > 0 ? Math.floor(baseValue) : 1;
  return Math.max(1, safeBase * 3 - 1);
}

const JIKAN_BASE_URL = 'https://api.jikan.moe/v4';
const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co';
const JIKAN_MIN_INTERVAL_MS = 360; // <= 2.77 req/s (under Jikan's 3 req/s limit)
const JIKAN_MAX_TOP_PAGE = 200;
const JIKAN_TIMEOUT_MS = 4_500; // Fail fast to AniList fallback when Jikan is unreachable
const JIKAN_CIRCUIT_COOLDOWN_MS = 3 * 60 * 1000; // Skip dead Jikan for 3 min before retrying
const JIKAN_ENRICH_TIMEOUT_MS = 3_500;
const ANILIST_TIMEOUT_MS = 8_000;
const ANILIST_ID_OFFSET = 1_000_000_000;
const ANILIST_FAV_SCALE = 2.5; // Align AniList favourites scale with MAL rarity thresholds
const IMAGE_TIMEOUT_MS = 10_000;
const MAX_CARD_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap
const CACHE_WARM_THRESHOLD = 150;
const MAX_PENDING_DROPS = 500;
const MAX_PENDING_TRADES = 200;

const ALLOWED_JIKAN_HOSTS = new Set(['api.jikan.moe']);
const ALLOWED_ANILIST_API_HOSTS = new Set(['graphql.anilist.co']);
const ALLOWED_MAL_IMAGE_HOSTS = new Set(['cdn.myanimelist.net']);
const ALLOWED_CARD_IMAGE_HOSTS = new Set(['cdn.myanimelist.net', 's4.anilist.co']);

/**
 * Computes card rarity & coin value strictly from MyAnimeList character favorites.
 */
export function calculateRarityFromFavorites(favorites: number): RarityInfo {
  const safeFavs = Number.isFinite(favorites) && favorites > 0 ? Math.floor(favorites) : 0;
  if (safeFavs >= 50_000) return RARITY_TABLE.mitico;
  if (safeFavs >= 15_000) return RARITY_TABLE.legendario;
  if (safeFavs >= 3_000) return RARITY_TABLE.epico;
  if (safeFavs >= 500) return RARITY_TABLE.raro;
  return RARITY_TABLE.comun;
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
 * Anti-SSRF validator for MyAnimeList card artwork URLs.
 * Strictly allows HTTPS on `cdn.myanimelist.net` resolving to public IPs only.
 */
export async function validateMalImageUrl(
  rawUrl: string,
  dnsResolver?: DnsResolver,
): Promise<string> {
  return validateAllowedHostHttpsUrl(rawUrl, ALLOWED_MAL_IMAGE_HOSTS, dnsResolver);
}

/**
 * Anti-SSRF validator for card artwork URLs from official MAL (`cdn.myanimelist.net`)
 * or AniList fallback (`s4.anilist.co`) CDNs only.
 */
export async function validateCardImageUrl(
  rawUrl: string,
  dnsResolver?: DnsResolver,
): Promise<string> {
  return validateAllowedHostHttpsUrl(rawUrl, ALLOWED_CARD_IMAGE_HOSTS, dnsResolver);
}

function isUsableMalImageUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (!rawUrl.startsWith('https://cdn.myanimelist.net/')) return false;
  const lower = rawUrl.toLowerCase();
  if (lower.includes('questionmark') || lower.includes('icon-banned')) {
    return false;
  }
  return true;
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

interface AniListCharacterItem {
  id?: number;
  name?: { full?: string };
  favourites?: number;
  image?: { large?: string };
  media?: { nodes?: Array<{ title?: { romaji?: string; english?: string } }> };
}

interface JikanTopCharacterItem {
  mal_id?: number;
  name?: string;
  favorites?: number;
  images?: {
    jpg?: {
      image_url?: string;
    };
  };
  anime?: Array<{ anime?: { title?: string } }>;
  manga?: Array<{ manga?: { title?: string } }>;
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
  | { status: 'roller_protected'; retryAfterSeconds: number }
  | { status: 'cooldown'; retryAfterMs: number };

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
  jikanMinIntervalMs?: number;
}

export class GachaService {
  private readonly db: BotDatabase;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly dnsResolver?: DnsResolver;
  private readonly now: () => number;
  private readonly randomIntFn: (min: number, maxExclusive: number) => number;
  private readonly jikanMinIntervalMs: number;

  private readonly pendingDrops = new Map<string, PendingDrop>();
  private readonly pendingTrades = new Map<string, PendingTradeProposal>();
  private readonly pendingSales = new Map<string, PendingPlayerSale>();

  // Serialized rate limiter for Jikan API (strictly <= 3 req/s) + circuit breaker
  private jikanQueue: Promise<void> = Promise.resolve();
  private lastJikanRequestAt = 0;
  private jikanUnhealthyUntil = 0;

  constructor(options: GachaServiceOptions) {
    this.db = options.db;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => Date.now());
    this.randomIntFn = options.randomIntFn ?? ((min, max) => randomInt(min, max));
    this.jikanMinIntervalMs = options.jikanMinIntervalMs ?? JIKAN_MIN_INTERVAL_MS;
  }

  /**
   * Executes `.r` for a registered user:
   * enforces 5 rolls / 3h, selects a character via Jikan v4 + SQLite cache,
   * validates & downloads the image strictly in memory (`Buffer`), and refunds on transient failure.
   */
  async rollCard(userPhone: string): Promise<RollOutcome> {
    const canonicalPhone = normalizeCanonicalUserId(userPhone);
    const now = this.now();
    this.pruneExpiredState(now);

    const rollSlot = this.db.consumeGachaRollAtomically(
      canonicalPhone,
      GACHA_MAX_ROLLS,
      GACHA_ROLL_WINDOW_MS,
      now,
    );
    if (!rollSlot.ok) {
      return { status: 'no_rolls', nextResetInMs: rollSlot.nextResetInMs };
    }

    try {
      const card = await this.pickRandomCharacterCard();
      const imageBuffer = await this.downloadCardImage(card.imageUrl);
      return {
        status: 'rolled',
        card,
        imageBuffer,
        rollsLeft: rollSlot.rollsLeft,
        nextResetInMs: rollSlot.nextResetInMs,
      };
    } catch (err) {
      this.db.refundGachaRoll(canonicalPhone, GACHA_MAX_ROLLS);
      throw err;
    }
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
      claimCooldownMs: GACHA_CLAIM_COOLDOWN_MS,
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
    if (tx.status === 'cooldown') {
      return { status: 'cooldown', retryAfterMs: tx.retryAfterMs };
    }

    // Keep the claimed tombstone briefly (until drop expiry) so late responders get "already_claimed"
    return { status: 'claimed', card: drop.card, cardId: tx.cardId };
  }

  getInventory(userPhone: string, rarityFilter?: GachaRarity): InventorySnapshot {
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(canonical);
    const state = this.db.getUserGachaState(canonical, GACHA_MAX_ROLLS);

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
    userPhone: string,
    slotNumber: number,
  ): Promise<{ slot: number; card: UserCardRecord; imageBuffer: Buffer } | null> {
    if (!Number.isInteger(slotNumber) || slotNumber < 1) {
      return null;
    }
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(canonical);
    const card = allCards[slotNumber - 1];
    if (!card) {
      return null;
    }
    const imageBuffer = await this.downloadCardImage(card.imageUrl);
    return { slot: slotNumber, card, imageBuffer };
  }

  sellCard(
    userPhone: string,
    slotNumber: number,
  ): { status: 'sold'; card: UserCardRecord; newCoins: number } | { status: 'not_found' } {
    if (!Number.isInteger(slotNumber) || slotNumber < 1) {
      return { status: 'not_found' };
    }
    const canonical = normalizeCanonicalUserId(userPhone);
    const allCards = this.db.listUserCards(canonical);
    const card = allCards[slotNumber - 1];
    if (!card) {
      return { status: 'not_found' };
    }
    return this.db.sellUserCardAtomically(canonical, card.id, GACHA_MAX_ROLLS);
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

    const proposerCards = this.db.listUserCards(proposer);
    const proposerCard = proposerCards[params.proposerSlot - 1];
    if (!proposerCard) {
      return { status: 'proposer_card_not_found' };
    }

    const targetCards = this.db.listUserCards(target);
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

  hasPendingSale(chatId: string, buyerPhone: string): boolean {
    const canonical = normalizeCanonicalUserId(buyerPhone);
    const sale = this.pendingSales.get(`${chatId}:${canonical}`);
    return Boolean(sale && this.now() <= sale.expiresAt);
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

    const sellerCards = this.db.listUserCards(seller);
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

    const buyerState = this.db.getUserGachaState(buyer, GACHA_MAX_ROLLS);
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
        'Failed to fetch MAL card image',
      );
      throw new AppError(
        'GACHA_IMAGE_FETCH_FAILED',
        'Could not fetch card image from MAL CDN',
        '⚠️ No pude descargar la imagen del personaje en este momento. Intenta otra vez.',
      );
    }

    if (!res.ok) {
      throw new AppError(
        'GACHA_IMAGE_HTTP_ERROR',
        `MAL CDN returned HTTP ${res.status}`,
        '⚠️ MyAnimeList no devolvió la imagen de la carta. Intenta de nuevo.',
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

  private async pickRandomCharacterCard(): Promise<GachaCardCacheRecord> {
    const cachedCount = this.db.countCachedGachaCards();
    const shouldQueryRemote = cachedCount < CACHE_WARM_THRESHOLD || this.randomIntFn(0, 100) < 35;

    let selected: GachaCardCacheRecord | null = null;
    const now = this.now();

    if (shouldQueryRemote) {
      const page = this.randomIntFn(1, JIKAN_MAX_TOP_PAGE + 1);

      // 1) Primary: Jikan v4 (MyAnimeList), skipped briefly if circuit breaker tripped
      if (now >= this.jikanUnhealthyUntil) {
        try {
          const pageCards = await this.fetchTopCharactersPage(page);
          if (pageCards.length > 0) {
            this.db.upsertGachaCardsBatch(pageCards);
            selected = pageCards[this.randomIntFn(0, pageCards.length)] ?? null;
          }
        } catch (err) {
          this.jikanUnhealthyUntil = this.now() + JIKAN_CIRCUIT_COOLDOWN_MS;
          this.logger.warn(
            { err: err instanceof Error ? err.message : 'unknown', cachedCount },
            'Jikan /top/characters request failed; failing over to AniList GraphQL',
          );
        }
      }

      // 2) Resilient fallback: AniList GraphQL API (Cloudflare-backed, returns anime title + image in 1 call)
      if (!selected) {
        try {
          const aniCards = await this.fetchAniListCharactersPage(page);
          if (aniCards.length > 0) {
            this.db.upsertGachaCardsBatch(aniCards);
            selected = aniCards[this.randomIntFn(0, aniCards.length)] ?? null;
          }
        } catch (err) {
          this.logger.warn(
            { err: err instanceof Error ? err.message : 'unknown', cachedCount },
            'AniList fallback failed; attempting SQLite cache fallback',
          );
        }
      }
    }

    if (!selected) {
      selected = this.db.getRandomCachedGachaCard();
    }

    if (!selected) {
      throw new AppError(
        'JIKAN_UNAVAILABLE',
        'Both Jikan and AniList APIs failed and cache is empty',
        '⚠️ No pude conectar con los servidores de cartas ahora mismo. Revisa tu conexión e intenta en unos segundos (no gastaste tu tirada).',
      );
    }

    // Best-effort enrichment for MAL cards missing anime/manga title (only while Jikan is healthy)
    if (!selected.animeTitle && selected.malId < ANILIST_ID_OFFSET && this.now() >= this.jikanUnhealthyUntil) {
      const enrichedTitle = await this.tryFetchCharacterPrimaryTitle(selected.malId);
      if (enrichedTitle) {
        const updated: GachaCardCacheRecord = {
          ...selected,
          animeTitle: enrichedTitle,
          cachedAt: this.now(),
        };
        this.db.upsertGachaCardCache(updated);
        selected = updated;
      }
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
        characters(sort: FAVOURITES_DESC) {
          id
          name { full }
          favourites
          image { large }
          media(perPage: 1, sort: POPULARITY_DESC) {
            nodes { title { romaji english } }
          }
        }
      }
    }`;

    const res = await this.fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Mei-Bot/1.0',
      },
      body: JSON.stringify({ query, variables: { page } }),
      signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`AniList HTTP ${res.status}`);
    }

    const payload = (await res.json()) as {
      data?: { Page?: { characters?: AniListCharacterItem[] } };
    };
    const items = Array.isArray(payload?.data?.Page?.characters)
      ? payload.data.Page.characters
      : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const item of items) {
      const rawId = typeof item.id === 'number' ? Math.trunc(item.id) : 0;
      const name = typeof item.name?.full === 'string' ? item.name.full.trim() : '';
      const imageUrl = item.image?.large;
      if (rawId <= 0 || !name || !isUsableAniListImageUrl(imageUrl)) {
        continue;
      }
      const rawFavs =
        typeof item.favourites === 'number' && Number.isFinite(item.favourites)
          ? Math.max(0, Math.trunc(item.favourites))
          : 0;
      const scaledFavs = Math.round(rawFavs * ANILIST_FAV_SCALE);
      const rarity = calculateRarityFromFavorites(scaledFavs);
      const mediaTitle =
        item.media?.nodes?.[0]?.title?.romaji?.trim() ??
        item.media?.nodes?.[0]?.title?.english?.trim() ??
        null;

      cards.push({
        malId: ANILIST_ID_OFFSET + rawId,
        name: name.slice(0, 100),
        animeTitle: mediaTitle ? mediaTitle.slice(0, 120) : null,
        imageUrl,
        favorites: scaledFavs,
        rarity: rarity.key,
        value: rarity.value,
        cachedAt: now,
      });
    }

    return cards;
  }

  private async fetchTopCharactersPage(page: number): Promise<GachaCardCacheRecord[]> {
    const url = await validateAllowedHostHttpsUrl(
      `${JIKAN_BASE_URL}/top/characters?page=${page}`,
      ALLOWED_JIKAN_HOSTS,
      this.dnsResolver,
    );

    const payload = await this.enqueueJikanJson<{ data?: JikanTopCharacterItem[] }>(
      url,
      JIKAN_TIMEOUT_MS,
    );

    const items = Array.isArray(payload?.data) ? payload.data : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const item of items) {
      const malId = typeof item.mal_id === 'number' ? Math.trunc(item.mal_id) : 0;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const imageUrl = item.images?.jpg?.image_url;
      if (malId <= 0 || !name || !isUsableMalImageUrl(imageUrl)) {
        continue;
      }
      const favorites =
        typeof item.favorites === 'number' && Number.isFinite(item.favorites)
          ? Math.max(0, Math.trunc(item.favorites))
          : 0;
      const rarity = calculateRarityFromFavorites(favorites);
      const animeTitle =
        item.anime?.[0]?.anime?.title?.trim() ??
        item.manga?.[0]?.manga?.title?.trim() ??
        null;

      cards.push({
        malId,
        name: name.slice(0, 100),
        animeTitle: animeTitle ? animeTitle.slice(0, 120) : null,
        imageUrl,
        favorites,
        rarity: rarity.key,
        value: rarity.value,
        cachedAt: now,
      });
    }

    return cards;
  }

  private async tryFetchCharacterPrimaryTitle(malId: number): Promise<string | null> {
    try {
      const url = await validateAllowedHostHttpsUrl(
        `${JIKAN_BASE_URL}/characters/${malId}/full`,
        ALLOWED_JIKAN_HOSTS,
        this.dnsResolver,
      );
      const payload = await this.enqueueJikanJson<{
        data?: {
          anime?: Array<{ anime?: { title?: string } }>;
          manga?: Array<{ manga?: { title?: string } }>;
        };
      }>(url, JIKAN_ENRICH_TIMEOUT_MS);

      const title =
        payload?.data?.anime?.[0]?.anime?.title?.trim() ??
        payload?.data?.manga?.[0]?.manga?.title?.trim() ??
        null;
      return title ? title.slice(0, 120) : null;
    } catch {
      return null;
    }
  }

  private enqueueJikanJson<T>(url: string, timeoutMs: number): Promise<T> {
    const task = this.jikanQueue.then(async (): Promise<T> => {
      const elapsed = this.now() - this.lastJikanRequestAt;
      const waitMs = this.jikanMinIntervalMs - elapsed;
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      this.lastJikanRequestAt = this.now();

      const res = await this.fetchFn(url, {
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mei-Bot/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        throw new Error(`Jikan HTTP ${res.status}`);
      }
      return (await res.json()) as T;
    });

    this.jikanQueue = task.then(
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
