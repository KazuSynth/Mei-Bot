import { randomInt } from 'node:crypto';
import type { Logger } from 'pino';
import type { GachaCardCacheRecord } from '../db/database.ts';
import type { AuthService } from '../security/auth-service.ts';
import {
  formatDurationCompact,
  GACHA_MAX_ROLLS,
  GachaRarity,
  getRarityInfo,
  MEI_BOT_PLAYER_ID,
  type GachaService,
  type PendingPlayerSale,
  type PendingTradeProposal,
} from './gacha-service.ts';
import type { GeminiChatService } from './gemini-service.ts';

export const AUTONOMOUS_ACTIVE_GROUP_WINDOW_MS = 18 * 60 * 60 * 1000; // 18 hours
export const HUMAN_DELAY_MIN_MS = 15 * 60 * 1000; // 15 minutes
export const HUMAN_DELAY_MAX_MS = 180 * 60 * 1000; // 3 hours

export interface AutonomousGroupTransport {
  sendGroupText: (chatId: string, text: string, quotedMessageId?: string) => Promise<void>;
  sendGroupImage: (chatId: string, image: Buffer, caption: string) => Promise<string | null>;
}

export interface MeiAutonomousPlayerOptions {
  auth: AuthService;
  gemini: GeminiChatService;
  gacha: GachaService;
  logger: Logger;
  now?: () => number;
  randomIntFn?: (min: number, maxExclusive: number) => number;
  reactionDelayMs?: () => number;
  betweenRollsDelayMs?: () => number;
  startupDelayMs?: () => number;
  decisionDelayMs?: () => number;
}

export interface MeiOfferDecision {
  accept: boolean;
  reason: string;
}

/**
 * Mei's independent judgment for `.trade @Mei` proposals:
 * compares rarity/value and community favorites so she accepts upgrades & fair trades
 * she likes, and firmly rejects lowball or bad trades.
 */
export function evaluateMeiTradeOffer(
  trade: PendingTradeProposal,
  randomIntFn: (min: number, maxExclusive: number) => number = (min, max) => randomInt(min, max),
): MeiOfferDecision {
  const offered = trade.proposerCard;
  const mine = trade.targetCard;
  const roll = randomIntFn(0, 100);

  // 1) Strictly better rarity/value for Mei -> almost always accepts
  if (offered.value > mine.value) {
    if (roll < 95) {
      return {
        accept: true,
        reason: `Uf, me sale ganando cambiar a ${mine.name} por ${offered.name}. Trato hecho.`,
      };
    }
    return {
      accept: false,
      reason: `Aunque ${offered.name} vale mas, ahorita le tengo cariño a ${mine.name}. Paso por hoy.`,
    };
  }

  // 2) Strictly worse rarity/value for Mei -> firmly rejects!
  if (offered.value < mine.value) {
    return {
      accept: false,
      reason: `Jaja ni de chiste te cambio a ${mine.name} por ${offered.name}, no me quieras ver la cara.`,
    };
  }

  // 3) Same rarity -> compare community favorites & mood
  if (offered.favorites >= mine.favorites * 1.15) {
    if (roll < 85) {
      return {
        accept: true,
        reason: `Me late, ${offered.name} esta mas top que ${mine.name}. Va, acepto.`,
      };
    }
    return {
      accept: false,
      reason: `Esta buena ${offered.name}, pero prefiero quedarme con ${mine.name}.`,
    };
  }

  if (offered.favorites >= mine.favorites * 0.75) {
    if (roll < 50) {
      return {
        accept: true,
        reason: `Estan parejos, va, por variar te cambio a ${mine.name} por ${offered.name}.`,
      };
    }
    return {
      accept: false,
      reason: `Mmm estan parejos pero me gusta mas ${mine.name}, asi que paso.`,
    };
  }

  // Same rarity, noticeably less popular
  if (roll < 15) {
    return {
      accept: true,
      reason: `Hoy ando de buenas, va, te acepto a ${offered.name} por ${mine.name}.`,
    };
  }
  return {
    accept: false,
    reason: `Neh, prefiero quedarme con ${mine.name}, es mucho mas popular que ${offered.name}.`,
  };
}

/**
 * Mei's independent judgment for `.vender <nº> @Mei <precio>` offers:
 * compares asking price against base value & card rarity so she buys bargains/fair icons
 * and rejects overpriced rip-offs or commons she doesn't want.
 */
export function evaluateMeiSaleOffer(
  sale: PendingPlayerSale,
  randomIntFn: (min: number, maxExclusive: number) => number = (min, max) => randomInt(min, max),
): MeiOfferDecision {
  const { card, price } = sale;
  const ratio = price / Math.max(1, card.value);
  const roll = randomIntFn(0, 100);

  // Overpriced (> 1.55x base value) -> always rejects
  if (ratio > 1.55) {
    return {
      accept: false,
      reason: `Estas loco pidiendo ${price.toLocaleString('en-US')} monedas por ${card.name} si su valor base es ${card.value.toLocaleString('en-US')}. Ni de chiste pago eso.`,
    };
  }

  // Slightly pricey (1.15x .. 1.55x) -> only considers Épico / Legendario / Mítico
  if (ratio > 1.15) {
    if (card.rarity === GachaRarity.Mitico || card.rarity === GachaRarity.Legendario) {
      if (roll < 75) {
        return {
          accept: true,
          reason: `Esta un poco carita pero por ser ${card.name} va, me la llevo.`,
        };
      }
      return {
        accept: false,
        reason: `Me tienta ${card.name}, pero ${price.toLocaleString('en-US')} monedas se me hace algo caro ahorita. Paso.`,
      };
    }
    if (card.rarity === GachaRarity.Epico && roll < 40) {
      return {
        accept: true,
        reason: `Va, te pago esas ${price.toLocaleString('en-US')} monedas por ${card.name}.`,
      };
    }
    return {
      accept: false,
      reason: `Muy caro para ${card.name}, bajale el precio si quieres que te la compre.`,
    };
  }

  // Fair price or bargain (<= 1.15x base value)
  if (card.rarity === GachaRarity.Mitico || card.rarity === GachaRarity.Legendario) {
    if (roll < 95) {
      return {
        accept: true,
        reason: `A ese precio ni lo pienso, ${card.name} se viene conmigo.`,
      };
    }
    return {
      accept: false,
      reason: `Buen precio, pero ando ahorrando mis monedas para despues.`,
    };
  }

  if (card.rarity === GachaRarity.Epico) {
    if (roll < 85) {
      return {
        accept: true,
        reason: `Precio justo por ${card.name}, va, te la compro.`,
      };
    }
    return {
      accept: false,
      reason: `Esta a buen precio pero ahorita no me interesa ${card.name}.`,
    };
  }

  if (card.rarity === GachaRarity.Raro) {
    if (roll < 60) {
      return {
        accept: true,
        reason: `Va, por ${price.toLocaleString('en-US')} monedas si me quedo con ${card.name}.`,
      };
    }
    return {
      accept: false,
      reason: `Paso de ${card.name}, mejor guardo mis monedas para algo mas pesado.`,
    };
  }

  // Común: only buys if super cheap or feels like it
  if (ratio <= 0.7 ? roll < 60 : roll < 20) {
    return {
      accept: true,
      reason: `Esta barata, va, te compro a ${card.name}.`,
    };
  }
  return {
    accept: false,
    reason: `Para que quiero comprar una comun como ${card.name}, mejor guardo mis monedas.`,
  };
}

/**
 * Picks a human-like randomized interval between Mei's autonomous card sessions
 * so she does NOT spam mechanically every 15 minutes:
 * - 20% quick mood:  15 – 30 minutes
 * - 45% normal mood: 45 – 95 minutes (~1 hour)
 * - 35% chill/busy: 105 – 180 minutes (~2 to 3 hours)
 */
export function pickHumanPlayDelayMs(
  randomIntFn: (min: number, maxExclusive: number) => number = (min, max) => randomInt(min, max),
): number {
  const bucket = randomIntFn(0, 100);
  if (bucket < 20) {
    return randomIntFn(15, 31) * 60 * 1000;
  }
  if (bucket < 65) {
    return randomIntFn(45, 96) * 60 * 1000;
  }
  return randomIntFn(105, 181) * 60 * 1000;
}

const RARITY_RANK: Record<string, number> = {
  [GachaRarity.Comun]: 1,
  [GachaRarity.Raro]: 2,
  [GachaRarity.Epico]: 3,
  [GachaRarity.Legendario]: 4,
  [GachaRarity.Mitico]: 5,
};

/**
 * Picks the index of Mei's favorite card from a batch of rolled cards
 * (highest rarity first, breaking ties by highest community favorites).
 */
export function pickFavoriteCardIndex(cards: readonly GachaCardCacheRecord[]): number {
  if (cards.length === 0) return -1;
  let bestIdx = 0;
  for (let i = 1; i < cards.length; i += 1) {
    const cur = cards[i]!;
    const best = cards[bestIdx]!;
    const curRank = RARITY_RANK[cur.rarity] ?? 0;
    const bestRank = RARITY_RANK[best.rarity] ?? 0;
    if (curRank > bestRank || (curRank === bestRank && cur.favorites > best.favorites)) {
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Decides probabilistically whether Mei wants to claim her favorite card after rolling all 3.
 */
export function shouldMeiClaimRarity(
  rarity: string,
  randomIntFn: (min: number, maxExclusive: number) => number = (min, max) => randomInt(min, max),
): boolean {
  const roll = randomIntFn(0, 100);
  switch (rarity) {
    case GachaRarity.Mitico:
      return true;
    case GachaRarity.Legendario:
      return roll < 98;
    case GachaRarity.Epico:
      return roll < 90;
    case GachaRarity.Raro:
      return roll < 65;
    default:
      return roll < 25;
  }
}

const CLAIM_LINES_HIGH = [
  (name: string) => `Ni loca dejo ir a ${name}, esta se viene directo a mi coleccion.`,
  (name: string) => `Uff, ${name}. Me la quedo yo antes de que alguien se avive.`,
  (name: string) => `De las 3 que saque, ${name} es la mejor de lejos. Me la quedo.`,
];

const CLAIM_LINES_NORMAL = [
  (name: string) => `De las que me salieron, ${name} es la que mas me gusto. Me la quedo.`,
  (name: string) => `Va, entre esas 3 me quedo con ${name}.`,
];

const SNIPE_LINES = [
  (name: string) => `Como nadie reclamo a ${name} despues de los 2 minutos, me la quedo yo.`,
  (name: string) => `Se durmieron con ${name}, ya paso a mi coleccion.`,
];

const SKIP_LINES = [
  () => 'Ninguna de las 3 me convencio la verdad, ahi se las dejo en la mesa por si las quieren.',
  () => 'Paso en esta ronda, se las dejo libres despues de los 2 min.',
];

/**
 * Lightweight, low-RAM autonomous player that lets Mei visibly execute `.r` (all 3 rolls)
 * and `.c` (claiming her favorite card from the 3) in active authorized groups at irregular
 * human-like intervals (15m to 3h).
 */
export class MeiAutonomousPlayer {
  private readonly auth: AuthService;
  private readonly gemini: GeminiChatService;
  private readonly gacha: GachaService;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly randomIntFn: (min: number, maxExclusive: number) => number;
  private readonly reactionDelayMs: () => number;
  private readonly betweenRollsDelayMs: () => number;
  private readonly startupDelayMs: () => number;
  private readonly decisionDelayMs: () => number;

  private transport: AutonomousGroupTransport | null = null;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastHumanActivityAt = new Map<string, number>();
  private readonly playedStartupGroups = new Set<string>();
  private readonly activeTurns = new Set<string>();
  private started = false;

  constructor(options: MeiAutonomousPlayerOptions) {
    this.auth = options.auth;
    this.gemini = options.gemini;
    this.gacha = options.gacha;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.randomIntFn = options.randomIntFn ?? ((min, max) => randomInt(min, max));
    this.reactionDelayMs = options.reactionDelayMs ?? (() => this.randomIntFn(3000, 6001));
    this.betweenRollsDelayMs = options.betweenRollsDelayMs ?? (() => this.randomIntFn(2500, 5001));
    this.startupDelayMs = options.startupDelayMs ?? (() => this.randomIntFn(5000, 10001));
    this.decisionDelayMs = options.decisionDelayMs ?? (() => this.randomIntFn(1500, 3201));
  }

  getDecisionDelayMs(): number {
    return this.decisionDelayMs();
  }

  evaluateTrade(trade: PendingTradeProposal): MeiOfferDecision {
    return evaluateMeiTradeOffer(trade, this.randomIntFn);
  }

  evaluateSale(sale: PendingPlayerSale): MeiOfferDecision {
    return evaluateMeiSaleOffer(sale, this.randomIntFn);
  }

  attachTransport(transport: AutonomousGroupTransport): void {
    this.transport = transport;
    if (this.started) {
      this.scheduleAllAuthorizedGroups();
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.scheduleAllAuthorizedGroups();
  }

  stop(): void {
    this.started = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  /**
   * Called whenever a human speaks in an authorized group so Mei knows the group is alive.
   */
  noteGroupActivity(chatId: string): void {
    if (!chatId.endsWith('@g.us')) return;
    this.lastHumanActivityAt.set(chatId, this.now());
    if (this.started && this.transport && !this.timers.has(chatId) && this.auth.isAuthorized(chatId)) {
      this.scheduleGroup(chatId);
    }
  }

  private scheduleAllAuthorizedGroups(): void {
    const groups = this.auth.listAuthorizedChats().filter((c) => c.chatId.endsWith('@g.us'));
    let staggerIndex = 0;
    for (const chat of groups) {
      if (this.timers.has(chat.chatId)) continue;
      if (!this.playedStartupGroups.has(chat.chatId)) {
        // Play an opening 3-roll + claim session shortly after bot boot!
        this.scheduleStartupOpening(chat.chatId, staggerIndex);
        staggerIndex += 1;
      } else {
        this.scheduleGroup(chat.chatId);
      }
    }
  }

  private scheduleStartupOpening(chatId: string, staggerIndex: number): void {
    if (!this.started) return;
    const baseDelay = this.startupDelayMs();
    const delayMs = baseDelay + staggerIndex * 4000;
    const timer = setTimeout(() => {
      this.timers.delete(chatId);
      this.playedStartupGroups.add(chatId);
      void this.runAutonomousTurn(chatId, undefined, true).finally(() => {
        if (this.started && this.auth.isAuthorized(chatId)) {
          this.scheduleGroup(chatId);
        }
      });
    }, delayMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.timers.set(chatId, timer);
  }

  private scheduleGroup(chatId: string): void {
    if (!this.started) return;
    const existing = this.timers.get(chatId);
    if (existing) {
      clearTimeout(existing);
    }

    const delayMs = pickHumanPlayDelayMs(this.randomIntFn);
    const timer = setTimeout(() => {
      this.timers.delete(chatId);
      void this.runAutonomousTurn(chatId).finally(() => {
        if (this.started && this.auth.isAuthorized(chatId)) {
          this.scheduleGroup(chatId);
        }
      });
    }, delayMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    this.timers.set(chatId, timer);
  }

  /**
   * Executes one human-like autonomous gacha session in `chatId`:
   * visibly sends `.r` up to 3 times, then picks & claims her favorite card by sending `.c`.
   */
  async runAutonomousTurn(
    chatId: string,
    overrideTransport?: AutonomousGroupTransport,
    bypassActivityCheck = false,
  ): Promise<'skipped' | 'sniped' | 'rolled_and_claimed' | 'rolled_only'> {
    // Prefer the live WhatsApp transport (stays fresh across reconnects & supports quoting `.c`)
    const getTransport = (): AutonomousGroupTransport | null =>
      this.transport ?? overrideTransport ?? null;
    if (!getTransport() || !chatId.endsWith('@g.us')) {
      return 'skipped';
    }
    if (!this.auth.isAuthorized(chatId) || !this.gemini.isGlobalAiEnabled()) {
      return 'skipped';
    }
    if (this.activeTurns.has(chatId)) {
      return 'skipped';
    }

    if (!bypassActivityCheck) {
      const lastActive = this.lastHumanActivityAt.get(chatId);
      if (!lastActive || this.now() - lastActive > AUTONOMOUS_ACTIVE_GROUP_WINDOW_MS) {
        return 'skipped';
      }
    }

    this.activeTurns.add(chatId);
    try {
      const cd = this.gacha.getCooldownStatus(chatId, MEI_BOT_PLAYER_ID);

      // 1) Opportunity check: snipe an unclaimed Épico/Legendario/Mítico drop past 2-min protection
      if (!bypassActivityCheck && cd.claimReady) {
        const claimable = this.gacha
          .listActiveDropsInChat(chatId, MEI_BOT_PLAYER_ID)
          .find(
            (d) =>
              !d.isProtectedForClaimer &&
              d.rollerPhone !== MEI_BOT_PLAYER_ID &&
              (d.card.rarity === GachaRarity.Mitico ||
                d.card.rarity === GachaRarity.Legendario ||
                d.card.rarity === GachaRarity.Epico),
          );

        if (claimable && this.randomIntFn(0, 100) < 65) {
          const t = getTransport();
          if (t) {
            await t.sendGroupText(chatId, '.c', claimable.messageId);
            const snipe = this.gacha.claimDrop({
              messageId: claimable.messageId,
              chatId,
              claimerPhone: MEI_BOT_PLAYER_ID,
            });
            if (snipe.status === 'claimed') {
              const r = getRarityInfo(snipe.card.rarity);
              const line = this.pickRandom(SNIPE_LINES)(snipe.card.name);
              await t.sendGroupText(
                chatId,
                `${line}\n🎉 *Mei* reclamó a ${r.emoji} *${snipe.card.name}* (*${r.label}* · ${snipe.card.value.toLocaleString('en-US')} 🪙).`,
              );
              return 'sniped';
            }
          }
        }
      }

      // 2) Send `.r` ONCE to drop all 3 unique cards (matching human `.r` behavior),
      //    with per-roll resilience so a transient API/socket glitch never aborts the session!
      const rollsToDo = Math.min(GACHA_MAX_ROLLS, cd.rollsLeft);
      if (rollsToDo <= 0) {
        return 'skipped';
      }

      const initTransport = getTransport();
      if (!initTransport) {
        return 'skipped';
      }
      await initTransport.sendGroupText(chatId, '.r');

      const rolledDrops: Array<{ messageId: string; card: GachaCardCacheRecord }> = [];
      const seenInBatch = new Set<number>();

      for (let i = 0; i < rollsToDo; i += 1) {
        if (i > 0) {
          const betweenMs = this.betweenRollsDelayMs();
          if (betweenMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, betweenMs));
          }
        }

        let succeeded = false;
        for (let attempt = 0; attempt < 2 && !succeeded; attempt += 1) {
          const t = getTransport();
          if (!t) break;
          try {
            const roll = await this.gacha.rollCard(chatId, MEI_BOT_PLAYER_ID, seenInBatch);
            if (roll.status !== 'rolled') {
              i = rollsToDo; // Out of rolls — stop loop cleanly
              break;
            }

            seenInBatch.add(roll.card.malId);
            const rarity = getRarityInfo(roll.card.rarity);
            const rollFooter = this.gacha.isNoCdMode()
              ? `🎲 Tirada *${i + 1}/${rollsToDo}* de *Mei* · ⚡ *Sin CD (test)*`
              : `🎲 Tirada *${i + 1}/${rollsToDo}* de *Mei* (${roll.rollsLeft}/${GACHA_MAX_ROLLS} restantes · recarga en ${formatDurationCompact(roll.nextResetInMs)})`;

            const caption = [
              `✨ *${roll.card.name}*`,
              ...(roll.card.animeTitle ? [`📺 *Obra:* ${roll.card.animeTitle}`] : []),
              `${rarity.emoji} *Rareza:* ${rarity.label}`,
              `❤️ *Favoritos:* ${roll.card.favorites.toLocaleString('en-US')}`,
              `🪙 *Valor:* ${roll.card.value.toLocaleString('en-US')} monedas`,
              '',
              'Responde a esta foto con `.c` o `.cpay` para reclamarla (2 min de protección para *Mei*, expira en 30 min).',
              rollFooter,
            ].join('\n');

            const sentId = await t.sendGroupImage(chatId, roll.imageBuffer, caption);
            if (sentId) {
              this.gacha.registerActiveDrop({
                messageId: sentId,
                chatId,
                card: roll.card,
                rollerPhone: MEI_BOT_PLAYER_ID,
              });
              rolledDrops.push({ messageId: sentId, card: roll.card });
            }
            succeeded = true;
          } catch (rollErr) {
            this.logger.warn(
              { chatId, rollIndex: i + 1, attempt: attempt + 1, err: rollErr instanceof Error ? rollErr.message : 'unknown' },
              'Transient error during Mei roll; retrying once',
            );
            if (attempt === 0) {
              const retryPause = Math.min(2500, this.betweenRollsDelayMs());
              if (retryPause > 0) {
                await new Promise((resolve) => setTimeout(resolve, retryPause));
              }
            }
          }
        }
      }

      if (rolledDrops.length === 0) {
        return 'skipped';
      }

      // 3) After finishing all 3 rolls, pick her favorite card and decide whether to claim it
      const updatedCd = this.gacha.getCooldownStatus(chatId, MEI_BOT_PLAYER_ID);
      const favIdx = pickFavoriteCardIndex(rolledDrops.map((d) => d.card));
      const favorite = favIdx >= 0 ? rolledDrops[favIdx] : undefined;
      const claimTransport = getTransport();

      if (
        claimTransport &&
        favorite &&
        updatedCd.claimReady &&
        shouldMeiClaimRarity(favorite.card.rarity, this.randomIntFn)
      ) {
        const pauseMs = this.reactionDelayMs();
        if (pauseMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }

        // Visibly send `.c` replying to the exact favorite card she chose!
        await claimTransport.sendGroupText(chatId, '.c', favorite.messageId);
        const claim = this.gacha.claimDrop({
          messageId: favorite.messageId,
          chatId,
          claimerPhone: MEI_BOT_PLAYER_ID,
        });
        if (claim.status === 'claimed') {
          const favRarity = getRarityInfo(claim.card.rarity);
          const isHigh =
            claim.card.rarity === GachaRarity.Mitico ||
            claim.card.rarity === GachaRarity.Legendario ||
            claim.card.rarity === GachaRarity.Epico;
          const line = this.pickRandom(isHigh ? CLAIM_LINES_HIGH : CLAIM_LINES_NORMAL)(
            claim.card.name,
          );
          await claimTransport.sendGroupText(
            chatId,
            `${line}\n🎉 *Mei* reclamó a ${favRarity.emoji} *${claim.card.name}* (*${favRarity.label}* · ${claim.card.value.toLocaleString('en-US')} 🪙).`,
          );
          return 'rolled_and_claimed';
        }
      } else if (claimTransport && updatedCd.claimReady) {
        const line = this.pickRandom(SKIP_LINES)();
        await claimTransport.sendGroupText(chatId, line);
      }

      return 'rolled_only';
    } catch (err) {
      this.logger.warn(
        { chatId, err: err instanceof Error ? err.message : 'unknown' },
        'Autonomous Mei gacha turn failed safely',
      );
      return 'skipped';
    } finally {
      this.activeTurns.delete(chatId);
    }
  }

  private pickRandom<T>(items: readonly T[]): T {
    return items[this.randomIntFn(0, items.length)]!;
  }
}
