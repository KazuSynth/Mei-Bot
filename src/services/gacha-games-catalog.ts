import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { GachaCardCacheRecord } from '../db/database.ts';
import { validateAllowedHostHttpsUrl, type DnsResolver } from '../security/url-validator.ts';
import type { GachaRarity } from './gacha-service.ts';

const RARITY_COIN_VALUES: Record<GachaRarity, number> = {
  comun: 50,
  raro: 150,
  epico: 400,
  legendario: 1000,
  mitico: 2500,
};

export type GachaGameId =
  | 'hsr'
  | 'genshin'
  | 'wuwa'
  | 'zzz'
  | 'blue_archive'
  | 'fgo'
  | 'uma_musume';

export interface GachaGameDefinition {
  id: GachaGameId;
  title: string;
  shortTitle: string;
  idOffset: number;
  aliases: readonly string[];
}

export const GACHA_GAMES: readonly GachaGameDefinition[] = [
  {
    id: 'hsr',
    title: 'Honkai: Star Rail',
    shortTitle: 'HSR',
    idOffset: 2_100_000_000,
    aliases: [
      'honkai star rail',
      'honkai: star rail',
      'honkai starrail',
      'honkaistarrail',
      'star rail',
      'starrail',
      'hsr',
      'honkai',
    ],
  },
  {
    id: 'genshin',
    title: 'Genshin Impact',
    shortTitle: 'Genshin',
    idOffset: 2_200_000_000,
    aliases: ['genshin impact', 'genshin', 'genshinimpact', 'gi', 'teyvat'],
  },
  {
    id: 'wuwa',
    title: 'Wuthering Waves',
    shortTitle: 'WuWa',
    idOffset: 2_300_000_000,
    aliases: ['wuthering waves', 'wuthering', 'wutheringwaves', 'wuwa', 'ww'],
  },
  {
    id: 'zzz',
    title: 'Zenless Zone Zero',
    shortTitle: 'ZZZ',
    idOffset: 2_400_000_000,
    aliases: ['zenless zone zero', 'zenless', 'zenlesszonezero', 'zzz', 'new eridu'],
  },
  {
    id: 'blue_archive',
    title: 'Blue Archive',
    shortTitle: 'Blue Archive',
    idOffset: 2_500_000_000,
    aliases: ['blue archive', 'bluearchive', 'ba', 'kivotos'],
  },
  {
    id: 'fgo',
    title: 'Fate/Grand Order',
    shortTitle: 'FGO',
    idOffset: 2_600_000_000,
    aliases: ['fate/grand order', 'fate grand order', 'fategrandorder', 'fgo', 'grand order', 'fate go'],
  },
  {
    id: 'uma_musume',
    title: 'Uma Musume: Pretty Derby',
    shortTitle: 'Uma Musume',
    idOffset: 2_700_000_000,
    aliases: ['uma musume', 'umamusume', 'uma musume pretty derby', 'pretty derby', 'uma'],
  },
] as const;

export const ALLOWED_GACHA_GAME_API_HOSTS = new Set<string>([
  'raw.githubusercontent.com',
  'gi.yatta.moe',
  'api.encore.moe',
  'schaledb.com',
  'api.atlasacademy.io',
  'umapyoi.net',
]);

export const ALLOWED_GACHA_GAME_IMAGE_HOSTS = new Set<string>([
  'raw.githubusercontent.com',
  'gi.yatta.moe',
  'api-v2.encore.moe',
  'enka.network',
  'schaledb.com',
  'static.atlasacademy.io',
  'images.microcms-assets.io',
]);

const GAME_API_TIMEOUT_MS = 12_000;
const ROSTER_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // Refresh live game rosters every 12h

/**
 * Curated community fan-favorite legends per gacha game that qualify for Mítico (🔴),
 * keeping Mítico prestigious & aligned with community popularity across every game.
 */
const MYTHIC_ICONS_BY_GAME: Record<GachaGameId, ReadonlySet<string>> = {
  hsr: new Set([
    'kafka',
    'firefly',
    'acheron',
    'dan heng • imbibitor lunae',
    'jingliu',
    'aventurine',
    'robin',
    'sunday',
    'the herta',
    'castorice',
    'phainon',
    'cyrene',
    'silver wolf',
    'blade',
    'feixiao',
    'sparkle',
    'ruan mei',
    'acheron',
    'gilgamesh',
    'rin tohsaka',
  ]),
  genshin: new Set([
    'furina',
    'raiden shogun',
    'hu tao',
    'zhongli',
    'nahida',
    'arlecchino',
    'neuvillette',
    'kaedehara kazuha',
    'xiao',
    'ganyu',
    'yae miko',
    'venti',
    'wanderer',
    'mavuika',
    'skirk',
    'columbina',
    'capitano',
    'sandrone',
    'tartaglia',
    'kamisato ayaka',
  ]),
  wuwa: new Set([
    'camellya',
    'changli',
    'jinhsi',
    'shorekeeper',
    'carlotta',
    'yinlin',
    'jiyan',
    'cartethyia',
    'zani',
    'phrolova',
    'brant',
  ]),
  zzz: new Set([
    'hoshimi miyabi',
    'miyabi',
    'ellen',
    'ellen joe',
    'jane doe',
    'jane',
    'burnice',
    'zhu yuan',
    'caesar',
    'astra yao',
    'evelyn',
    'trigger',
    'yixuan',
  ]),
  blue_archive: new Set([
    'hina',
    'shiroko',
    'shiroko (terror)',
    'hoshino',
    'mika',
    'yuuka',
    'aris',
    'alice',
    'aru',
    'asuna',
    'karin',
    'toki',
    'rio',
    'kisaki',
    'wakamo',
    'izuna',
    'mari',
    'hina (dress)',
  ]),
  fgo: new Set([
    'altria pendragon',
    'artoria pendragon',
    'gilgamesh',
    "jeanne d'arc (alter)",
    'morgan',
    'oberon',
    'altria caster',
    'merlin',
    'scathach',
    'scáthach',
    'ereshkigal',
    'ishtar',
    'mash kyrielight',
    'melusine',
    'mélusine',
    'koyanskaya of light',
    'musashi miyamoto',
    'miyamoto musashi',
    'space ishtar',
    'kama',
    'arthur pendragon (prototype)',
    'okita souji',
    'draco',
    'arcueid brunestud',
    'archetype: earth',
  ]),
  uma_musume: new Set([
    'oguri cap',
    'gold ship',
    'special week',
    'silence suzuka',
    'tokai teio',
    'kitasan black',
    'rice shower',
    'mejiro mcqueen',
    'symboli rudolf',
    'daiwa scarlet',
    'vodka',
    'manhattan cafe',
    'agnes tachyon',
    'satono diamond',
    'tm opera o',
    'mihono bourbon',
  ]),
};

const HSR_PATH_LABELS: Record<string, string> = {
  Warrior: 'Destruction',
  Knight: 'Preservation',
  Shaman: 'Harmony',
  Memory: 'Remembrance',
  Rogue: 'Hunt',
  Mage: 'Erudition',
  Warlock: 'Nihility',
  Priest: 'Abundance',
  Elation: 'Elation',
};

function normalizeLookupKey(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s:\/•\-'.()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripRichTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Protagonists / flagship mascots of each gacha game — guaranteed at least Legendario (🟡)
 * (or Mítico if also listed in MYTHIC_ICONS_BY_GAME).
 */
const LEGENDARY_FLOOR_BY_GAME: Record<GachaGameId, ReadonlySet<string>> = {
  hsr: new Set([
    'march 7th',
    'dan heng',
    'welt',
    'himeko',
    'bronya',
    'seele',
    'jing yuan',
    'luocha',
    'huohuo',
    'black swan',
    'boothill',
    'jade',
    'topaz & numby',
    'dr. ratio',
    'fu xuan',
    'argenti',
    'aglaea',
    'mydei',
    'anaxa',
    'cipher',
    'tribbie',
    'hyacine',
    'evernight',
  ]),
  genshin: new Set([
    'aether (traveler)',
    'lumine (traveler)',
    'diluc',
    'jean',
    'keqing',
    'mona',
    'klee',
    'albedo',
    'eula',
    'yoimiya',
    'sangonomiya kokomi',
    'arataki itto',
    'shenhe',
    'kamisato ayato',
    'yelan',
    'cyno',
    'nilou',
    'alhaitham',
    'baizhu',
    'lyney',
    'wriothesley',
    'navia',
    'xianyun',
    'clorinde',
    'kinich',
    'xilonen',
    'chasca',
    'citlali',
  ]),
  wuwa: new Set([
    'yangyang',
    'encore',
    'verina',
    'calcharo',
    'xiangli yao',
    'zhezhi',
    'roccia',
    'phoebe',
    'cantarella',
  ]),
  zzz: new Set([
    'anby',
    'nicole',
    'billy',
    'soldier 11',
    'lycaon',
    'grace',
    'koleda',
    'rina',
    'nekomata',
    'qingyi',
    'yanagi',
    'lighter',
    'harumasa',
    'vivian',
    'hugo',
  ]),
  blue_archive: new Set([
    'serika',
    'nonomi',
    'ayane',
    'noa',
    'koyuki',
    'neru',
    'akane',
    'hifumi',
    'azusa',
    'hanako',
    'koharu',
    'nagisa',
    'seia',
    'ichika',
    'hasumi',
    'tsurugi',
    'saori',
    'atsuko',
    'haruna',
    'fuuka',
    'mutsuki',
    'kayoko',
    'haruka',
    'iori',
    'ako',
    'iroha',
    'shun',
    'kokona',
    'cherino',
    'miyako',
    'saki',
    'moe',
    'miyu',
  ]),
  fgo: new Set([
    'emiya',
    'cu chulainn',
    'cú chulainn',
    'medusa',
    'nero claudius',
    'tamamo-no-mae',
    "jeanne d'arc",
    'mordred',
    'karna',
    'arjuna',
    'arjuna (alter)',
    'edmond dantes',
    'edmond dantès',
    'ozymandias',
    'enkidu',
    'first hassan',
    'abigail williams',
    'hokusai',
    'katsushika hokusai',
    'achilles',
    'skadi',
    'scathach-skadi',
    'scáthach-skadi',
    'oda nobunaga',
    'kukulcan',
    'tezcatlipoca',
    'tiamat',
  ]),
  uma_musume: new Set([
    'maruzensky',
    'fuji kiseki',
    'taiki shuttle',
    'grass wonder',
    'hishi amazon',
    'el condor pasa',
    't.m. opera o',
    'narita brian',
    'air groove',
    'tamamo cross',
    'fine motion',
    'biwa hayahide',
    'mayano top gun',
    'mihono bourbon',
    'super creek',
    'narita taishin',
    'curren chan',
    'smart falcon',
    'king halo',
    'nice nature',
    'twin turbo',
    'katsuragi ace',
    'mr. c.b.',
    'gentildonna',
    'orfevre',
    'jungle pocket',
  ]),
};

function isGachaProtagonist(gameId: GachaGameId, cleanKey: string): boolean {
  if (gameId === 'hsr' && cleanKey.startsWith('trailblazer')) return true;
  if (gameId === 'genshin' && (cleanKey.startsWith('aether') || cleanKey.startsWith('lumine'))) return true;
  if (gameId === 'wuwa' && cleanKey.startsWith('rover')) return true;
  if (gameId === 'fgo' && cleanKey.includes('mash kyrielight')) return true;
  return false;
}

/**
 * Computes a deterministic popularity score and rarity tier for a gacha game character
 * aligned with Mei-Bot's 5-tier community rarity scale.
 * - Protagonists & flagship icons are guaranteed at least Legendario (🟡).
 * - Mainstream playable 4★/SR characters are never downgraded to Común (⚪).
 */
function buildGachaGameCardRarity(
  gameId: GachaGameId,
  name: string,
  tierHint: 'mythic_candidate' | 'top' | 'high' | 'mid' | 'low',
): { rarity: GachaRarity; value: number; favorites: number } {
  const cleanKey = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  // Deterministic jitter from name hash so favorites look authentic & stable across restarts
  const digest = createHash('sha256').update(`${gameId}:${cleanKey}`).digest();
  const jitter = ((digest[0] ?? 0) << 8) | (digest[1] ?? 0); // 0..65535
  const ratio = jitter / 65535;

  const isMythicIcon = MYTHIC_ICONS_BY_GAME[gameId].has(cleanKey);
  if (isMythicIcon && (tierHint === 'mythic_candidate' || tierHint === 'top' || tierHint === 'high')) {
    return {
      rarity: 'mitico',
      value: RARITY_COIN_VALUES.mitico,
      favorites: Math.round(15_500 + ratio * 12_500),
    };
  }

  // Protagonists and flagship icons of each gacha game are at least Legendario
  if (isGachaProtagonist(gameId, cleanKey) || LEGENDARY_FLOOR_BY_GAME[gameId].has(cleanKey)) {
    return {
      rarity: 'legendario',
      value: RARITY_COIN_VALUES.legendario,
      favorites: Math.round(6_000 + ratio * 7_500),
    };
  }

  switch (tierHint) {
    case 'mythic_candidate':
    case 'top':
      // Top 5★ / S-Rank / SSR: ~80% Legendario, ~20% Épico (deterministic per character)
      if (ratio >= 0.2) {
        return {
          rarity: 'legendario',
          value: RARITY_COIN_VALUES.legendario,
          favorites: Math.round(5_400 + ratio * 7_600),
        };
      }
      return {
        rarity: 'epico',
        value: RARITY_COIN_VALUES.epico,
        favorites: Math.round(2_400 + ratio * 2_400),
      };

    case 'high':
      // Playable 4★ / SR / Uma Musume: Épico (~55%) or Raro (~45%) — NEVER Común
      if (ratio >= 0.45) {
        return {
          rarity: 'epico',
          value: RARITY_COIN_VALUES.epico,
          favorites: Math.round(1_900 + ratio * 2_800),
        };
      }
      return {
        rarity: 'raro',
        value: RARITY_COIN_VALUES.raro,
        favorites: Math.round(700 + ratio * 1_050),
      };

    case 'mid':
      // Regular 2★ (BA) / 3★ (FGO): Raro (~70%) or Común (~30%)
      if (ratio >= 0.3) {
        return {
          rarity: 'raro',
          value: RARITY_COIN_VALUES.raro,
          favorites: Math.round(650 + ratio * 1_100),
        };
      }
      return {
        rarity: 'comun',
        value: RARITY_COIN_VALUES.comun,
        favorites: Math.round(220 + ratio * 360),
      };

    case 'low':
    default:
      return {
        rarity: 'comun',
        value: RARITY_COIN_VALUES.comun,
        favorites: Math.round(120 + ratio * 420),
      };
  }
}

/**
 * Resolves a user's query (name, abbreviation, or fandom alias in any language)
 * to one of the supported live gacha games, or null if it isn't a gacha game query.
 */
export function resolveGachaGameByQuery(rawQuery: string): GachaGameDefinition | null {
  const key = normalizeLookupKey(rawQuery);
  if (!key || key.length < 2) return null;

  // 1. Exact alias match
  for (const game of GACHA_GAMES) {
    if (game.aliases.includes(key) || normalizeLookupKey(game.title) === key) {
      return game;
    }
  }

  // 2. Partial match for queries >= 4 chars (e.g. "star rail personajes", "honkai star", "genshin")
  if (key.length >= 4) {
    for (const game of GACHA_GAMES) {
      const normalizedTitle = normalizeLookupKey(game.title);
      if (normalizedTitle.includes(key) || key.includes(normalizedTitle)) {
        return game;
      }
      for (const alias of game.aliases) {
        if (alias.length >= 4 && (alias.includes(key) || key.includes(alias))) {
          return game;
        }
      }
    }
  }

  return null;
}

export interface GachaGamesCatalogOptions {
  logger: Logger;
  fetchFn?: typeof fetch;
  dnsResolver?: DnsResolver;
  now?: () => number;
}

interface CachedRoster {
  fetchedAt: number;
  cards: GachaCardCacheRecord[];
}

/**
 * Live, auto-updating gacha games character catalog (Honkai: Star Rail, Genshin Impact,
 * Wuthering Waves, Zenless Zone Zero, Blue Archive, Fate/Grand Order, Uma Musume).
 * - Fetches live community-maintained JSON rosters on demand with a 12h in-memory TTL
 * - Enforces strict HTTPS host allowlists & public DNS anti-SSRF checks on every API call
 * - Maps every character into deterministic non-colliding IDs (`2_100_000_000+`)
 */
export class GachaGamesCatalog {
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly dnsResolver?: DnsResolver;
  private readonly now: () => number;
  private readonly rosterCache = new Map<GachaGameId, CachedRoster>();
  private readonly inflightFetches = new Map<GachaGameId, Promise<GachaCardCacheRecord[]>>();

  constructor(options: GachaGamesCatalogOptions) {
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.dnsResolver = options.dnsResolver;
    this.now = options.now ?? (() => Date.now());
  }

  listSupportedGames(): readonly GachaGameDefinition[] {
    return GACHA_GAMES;
  }

  async getGameRoster(gameId: GachaGameId, forceRefresh = false): Promise<GachaCardCacheRecord[]> {
    const now = this.now();
    const cached = this.rosterCache.get(gameId);
    if (!forceRefresh && cached && now - cached.fetchedAt < ROSTER_CACHE_TTL_MS) {
      return cached.cards;
    }

    const inflight = this.inflightFetches.get(gameId);
    if (inflight) {
      return inflight;
    }

    const promise = this.fetchGameRosterLive(gameId)
      .then((cards) => {
        if (cards.length > 0) {
          this.rosterCache.set(gameId, { fetchedAt: this.now(), cards });
        }
        return cards;
      })
      .finally(() => {
        this.inflightFetches.delete(gameId);
      });

    this.inflightFetches.set(gameId, promise);
    return promise;
  }

  private async fetchJson<T>(rawUrl: string): Promise<T> {
    const safeUrl = await validateAllowedHostHttpsUrl(
      rawUrl,
      ALLOWED_GACHA_GAME_API_HOSTS,
      this.dnsResolver,
    );
    const res = await this.fetchFn(safeUrl, {
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Mei-Bot/1.0',
      },
      signal: AbortSignal.timeout(GAME_API_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Gacha API HTTP ${res.status} for ${rawUrl}`);
    }
    return (await res.json()) as T;
  }

  private async fetchGameRosterLive(gameId: GachaGameId): Promise<GachaCardCacheRecord[]> {
    try {
      switch (gameId) {
        case 'hsr':
          return await this.fetchHsrRoster();
        case 'genshin':
          return await this.fetchGenshinRoster();
        case 'wuwa':
          return await this.fetchWuWaRoster();
        case 'zzz':
          return await this.fetchZzzRoster();
        case 'blue_archive':
          return await this.fetchBlueArchiveRoster();
        case 'fgo':
          return await this.fetchFgoRoster();
        case 'uma_musume':
          return await this.fetchUmaMusumeRoster();
      }
    } catch (err) {
      this.logger.warn(
        { gameId, err: err instanceof Error ? err.message : 'unknown' },
        'Failed to fetch live gacha game roster',
      );
      return this.rosterCache.get(gameId)?.cards ?? [];
    }
  }

  private async fetchHsrRoster(): Promise<GachaCardCacheRecord[]> {
    interface StarRailChar {
      id?: string;
      name?: string;
      rarity?: number;
      path?: string;
      preview?: string;
    }

    const data = await this.fetchJson<Record<string, StarRailChar>>(
      'https://raw.githubusercontent.com/Mar-7th/StarRailRes/master/index_new/en/characters.json',
    );
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    const seenTrailblazerPaths = new Set<string>();

    for (const [key, item] of Object.entries(data)) {
      const numericId = Number.parseInt(item.id ?? key, 10);
      if (!Number.isFinite(numericId) || numericId <= 0) continue;

      let name = stripRichTags(item.name ?? '');
      if (!name) continue;

      // Collapse male/female Trailblazer `{NICKNAME}` pairs into one clean card per Path
      if (name === '{NICKNAME}' || name.toLowerCase() === 'trailblazer') {
        const pathLabel = HSR_PATH_LABELS[item.path ?? ''] ?? (item.path || 'Trailblazer');
        if (seenTrailblazerPaths.has(pathLabel)) {
          continue;
        }
        seenTrailblazerPaths.add(pathLabel);
        name = `Trailblazer (${pathLabel})`;
      }

      const previewPath =
        typeof item.preview === 'string' && item.preview.startsWith('image/')
          ? item.preview
          : `image/character_preview/${numericId}.png`;
      const imageUrl = `https://raw.githubusercontent.com/Mar-7th/StarRailRes/master/${previewPath}`;
      const star = typeof item.rarity === 'number' ? item.rarity : 4;
      const tierHint = star >= 5 ? 'mythic_candidate' : 'high';
      const scored = buildGachaGameCardRarity('hsr', name, tierHint);

      cards.push({
        malId: 2_100_000_000 + numericId,
        name: name.slice(0, 100),
        animeTitle: 'Honkai: Star Rail',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchGenshinRoster(): Promise<GachaCardCacheRecord[]> {
    interface YattaGenshinItem {
      id?: string | number;
      name?: string;
      rank?: number;
      region?: string;
      icon?: string;
      beta?: boolean;
    }

    const payload = await this.fetchJson<{ data?: { items?: Record<string, YattaGenshinItem> } }>(
      'https://gi.yatta.moe/api/v2/en/avatar',
    );
    const items = payload?.data?.items ?? {};
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    const seenTravelerIcons = new Set<string>();

    for (const [key, item] of Object.entries(items)) {
      if (item.beta) continue;
      const icon = typeof item.icon === 'string' ? item.icon.trim() : '';
      if (!icon || !icon.startsWith('UI_AvatarIcon_')) continue;

      const rawIdStr = String(item.id ?? key);
      const numericPrefix = Number.parseInt(rawIdStr.split('-')[0] ?? '', 10);
      if (!Number.isFinite(numericPrefix) || numericPrefix <= 0) continue;

      let name = stripRichTags(item.name ?? '');
      if (!name) continue;

      let imageUrl: string;
      let uniqueNumericOffset = numericPrefix % 10_000_000;

      // Collapse multi-element Traveler dupes into 1 Aether + 1 Lumine
      if (item.region === 'MAINACTOR' || name.toLowerCase() === 'traveler') {
        if (seenTravelerIcons.has(icon)) continue;
        seenTravelerIcons.add(icon);
        const isGirl = icon.includes('PlayerGirl');
        name = isGirl ? 'Lumine (Traveler)' : 'Aether (Traveler)';
        uniqueNumericOffset = isGirl ? 7 : 5;
        imageUrl = `https://gi.yatta.moe/assets/UI/${icon}.png`;
      } else {
        const slug = icon.slice('UI_AvatarIcon_'.length);
        if (!/^[A-Za-z0-9_]+$/.test(slug)) continue;
        imageUrl = `https://gi.yatta.moe/assets/UI/UI_Gacha_AvatarImg_${slug}.png`;
      }

      const star = typeof item.rank === 'number' ? item.rank : 4;
      const tierHint = star >= 5 ? 'mythic_candidate' : 'high';
      const scored = buildGachaGameCardRarity('genshin', name, tierHint);

      cards.push({
        malId: 2_200_000_000 + uniqueNumericOffset,
        name: name.slice(0, 100),
        animeTitle: 'Genshin Impact',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchWuWaRoster(): Promise<GachaCardCacheRecord[]> {
    interface EncoreWuWaChar {
      Id?: number;
      Name?: string;
      QualityId?: number;
      RoleHeadIcon?: string;
    }

    const payload = await this.fetchJson<{ roleList?: EncoreWuWaChar[] }>(
      'https://api.encore.moe/en/character',
    );
    const list = Array.isArray(payload?.roleList) ? payload.roleList : [];
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];
    const seenNames = new Set<string>();

    for (const item of list) {
      const id = typeof item.Id === 'number' ? Math.trunc(item.Id) : 0;
      const name = stripRichTags(item.Name ?? '');
      const imageUrl = typeof item.RoleHeadIcon === 'string' ? item.RoleHeadIcon.trim() : '';
      if (id <= 0 || !name || !imageUrl.startsWith('https://api-v2.encore.moe/')) continue;

      const nameKey = name.toLowerCase();
      if (seenNames.has(nameKey)) continue;
      seenNames.add(nameKey);

      const star = typeof item.QualityId === 'number' ? item.QualityId : 4;
      const tierHint = star >= 5 ? 'mythic_candidate' : 'high';
      const scored = buildGachaGameCardRarity('wuwa', name, tierHint);

      cards.push({
        malId: 2_300_000_000 + id,
        name: name.slice(0, 100),
        animeTitle: 'Wuthering Waves',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchZzzRoster(): Promise<GachaCardCacheRecord[]> {
    interface EnkaZzzAvatar {
      Name?: string;
      Rarity?: number;
      Image?: string;
    }

    const [avatars, locs] = await Promise.all([
      this.fetchJson<Record<string, EnkaZzzAvatar>>(
        'https://raw.githubusercontent.com/EnkaNetwork/API-docs/master/store/zzz/avatars.json',
      ),
      this.fetchJson<{ en?: Record<string, string> }>(
        'https://raw.githubusercontent.com/EnkaNetwork/API-docs/master/store/zzz/locs.json',
      ),
    ]);
    const enMap = locs?.en ?? {};
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const [idStr, item] of Object.entries(avatars)) {
      const id = Number.parseInt(idStr, 10);
      if (!Number.isFinite(id) || id <= 0) continue;

      const rawNameKey = item.Name ?? '';
      const localized = stripRichTags(enMap[rawNameKey] ?? '');
      const fallbackName = rawNameKey.split('_').at(-1) ?? '';
      const name = localized || fallbackName;
      const imgPath = typeof item.Image === 'string' ? item.Image.trim() : '';
      if (!name || !imgPath.startsWith('/ui/zzz/')) continue;

      const imageUrl = `https://enka.network${imgPath}`;
      // In ZZZ Enka metadata, Rarity 4 = S-Rank, Rarity 3 = A-Rank
      const rarityNum = typeof item.Rarity === 'number' ? item.Rarity : 3;
      const tierHint = rarityNum >= 4 ? 'mythic_candidate' : 'high';
      const scored = buildGachaGameCardRarity('zzz', name, tierHint);

      cards.push({
        malId: 2_400_000_000 + id,
        name: name.slice(0, 100),
        animeTitle: 'Zenless Zone Zero',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchBlueArchiveRoster(): Promise<GachaCardCacheRecord[]> {
    interface SchaleStudent {
      Id?: number;
      Name?: string;
      StarGrade?: number;
      IsReleased?: boolean[];
    }

    const raw = await this.fetchJson<Record<string, SchaleStudent> | SchaleStudent[]>(
      'https://schaledb.com/data/en/students.min.json',
    );
    const list = Array.isArray(raw) ? raw : Object.values(raw);
    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const item of list) {
      const id = typeof item.Id === 'number' ? Math.trunc(item.Id) : 0;
      const name = stripRichTags(item.Name ?? '');
      if (id <= 0 || !name) continue;
      if (Array.isArray(item.IsReleased) && !item.IsReleased.some(Boolean)) continue;

      const imageUrl = `https://schaledb.com/images/student/portrait/${id}.webp`;
      const star = typeof item.StarGrade === 'number' ? item.StarGrade : 1;
      const tierHint = star >= 3 ? 'mythic_candidate' : star === 2 ? 'mid' : 'low';
      const scored = buildGachaGameCardRarity('blue_archive', name, tierHint);

      cards.push({
        malId: 2_500_000_000 + id,
        name: name.slice(0, 100),
        animeTitle: 'Blue Archive',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchFgoRoster(): Promise<GachaCardCacheRecord[]> {
    interface AtlasServant {
      id?: number;
      collectionNo?: number;
      name?: string;
      type?: string;
      rarity?: number;
    }

    const list = await this.fetchJson<AtlasServant[]>(
      'https://api.atlasacademy.io/export/NA/basic_servant.json',
    );
    if (!Array.isArray(list)) return [];

    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const item of list) {
      const id = typeof item.id === 'number' ? Math.trunc(item.id) : 0;
      const colNo = typeof item.collectionNo === 'number' ? Math.trunc(item.collectionNo) : 0;
      const name = stripRichTags(item.name ?? '');
      if (id <= 0 || colNo <= 0 || !name) continue;
      if (item.type !== 'normal' && item.type !== 'heroine') continue;

      const imageUrl = `https://static.atlasacademy.io/NA/CharaGraph/${id}/${id}a@1.png`;
      const star = typeof item.rarity === 'number' ? item.rarity : 3;
      const tierHint =
        star >= 5 ? 'mythic_candidate' : star === 4 ? 'high' : star === 3 ? 'mid' : 'low';
      const scored = buildGachaGameCardRarity('fgo', name, tierHint);

      cards.push({
        malId: 2_600_000_000 + colNo,
        name: name.slice(0, 100),
        animeTitle: 'Fate/Grand Order',
        imageUrl,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }

  private async fetchUmaMusumeRoster(): Promise<GachaCardCacheRecord[]> {
    interface UmaCharacter {
      id?: number;
      name_en?: string;
      thumb_img?: string;
      category_label_en?: string;
    }

    const list = await this.fetchJson<UmaCharacter[]>(
      'https://umapyoi.net/api/v1/character/list',
    );
    if (!Array.isArray(list)) return [];

    const now = this.now();
    const cards: GachaCardCacheRecord[] = [];

    for (const item of list) {
      const id = typeof item.id === 'number' ? Math.trunc(item.id) : 0;
      const name = stripRichTags(item.name_en ?? '');
      const thumb = typeof item.thumb_img === 'string' ? item.thumb_img.trim() : '';
      if (id <= 0 || !name || !thumb.startsWith('https://images.microcms-assets.io/')) continue;

      const isUmamusume =
        !item.category_label_en ||
        item.category_label_en.toLowerCase().includes('umamusume');
      const tierHint = isUmamusume ? 'high' : 'mid';
      const scored = buildGachaGameCardRarity('uma_musume', name, tierHint);

      cards.push({
        malId: 2_700_000_000 + id,
        name: name.slice(0, 100),
        animeTitle: 'Uma Musume: Pretty Derby',
        imageUrl: thumb,
        favorites: scored.favorites,
        rarity: scored.rarity,
        value: scored.value,
        cachedAt: now,
      });
    }

    return cards.sort((a, b) => b.favorites - a.favorites);
  }
}
