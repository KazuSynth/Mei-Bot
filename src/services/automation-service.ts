import type { Logger } from 'pino';
import {
  normalizeCanonicalUserId,
  type AdminRuleActionType,
  type AdminRuleRecord,
  type AdminRuleType,
  type AutomationEffectType,
  type AutomationTriggerType,
  type BotDatabase,
  type UserAutomationRecord,
  type UserReminderKind,
  type UserReminderRecord,
} from '../db/database.ts';
import type { TempSandbox } from '../security/temp-sandbox.ts';
import { formatCardRollCaption, frameCardImageWithRarity } from './card-formatter.ts';
import {
  formatDurationCompact,
  GACHA_CLAIM_COOLDOWN_MS,
  GACHA_MAX_ROLLS,
  GACHA_ROLL_WINDOW_MS,
  getRarityInfo,
  rarityRank,
  type GachaService,
} from './gacha-service.ts';

export interface ReminderTransport {
  sendReminderText: (chatId: string, text: string, mentions?: string[]) => Promise<void>;
  sendGroupImage?: (
    chatId: string,
    image: Buffer,
    caption: string,
    mentions?: string[],
  ) => Promise<string | null>;
}

export interface AutomationServiceOptions {
  db: BotDatabase;
  gacha?: GachaService;
  sandbox?: TempSandbox;
  logger: Logger;
  now?: () => number;
  tickIntervalMs?: number;
}

const MAX_ACTIVE_ADMIN_RULES = 50;
const MAX_ACTIVE_AUTOMATIONS_PER_USER = 8;
const MAX_PENDING_REMINDERS_PER_USER = 8;
const MIN_REMINDER_DELAY_MS = 15 * 1000; // 15 seconds
const MAX_REMINDER_DELAY_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_TICK_INTERVAL_MS = 15 * 1000; // 15 seconds
const COMMAND_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const SAFE_AUTO_RUN_COMMANDS = new Set(['cd', 'inv', 'status', 'help']);

export function formatUserAutomationSummary(
  auto: UserAutomationRecord,
  resolveUserLabel?: (userId: string) => string,
  nowMs?: number,
): string {
  const who =
    auto.targetUserId === '*'
      ? 'cualquiera'
      : resolveUserLabel
        ? resolveUserLabel(auto.targetUserId)
        : auto.username || auto.targetUserId;
  const expirySuffix =
    auto.expiresAt > 0 && nowMs
      ? ` _(por ${formatDurationCompact(Math.max(1000, auto.expiresAt - nowMs))})_`
      : auto.expiresAt === 0
        ? ' _(permanente)_'
        : '';

  if (auto.triggerType === 'auto_roll') {
    const mode = auto.effectPayload === 'claim' ? 'tirar `.r` + reclamar la mejor carta' : 'tirar `.r` automáticamente';
    return `*#${auto.id}* Auto-tiradas de *${who}*: ${mode} cada que cargue su CD y notificar${expirySuffix}`;
  }
  if (auto.triggerType === 'cd_watcher') {
    return `*#${auto.id}* Auto-aviso de CD de *${who}*: notificar siempre que su \`.r\` o \`.c\` vuelva a estar listo${expirySuffix}`;
  }
  if (auto.triggerType === 'periodic') {
    return `*#${auto.id}* Cada *${formatDurationCompact(auto.delayMs)}* recordar a *${who}*: "${auto.effectPayload}"${expirySuffix}`;
  }

  const triggerStr =
    auto.triggerType === 'on_command'
      ? `cada vez que *${who}* use \`.${auto.triggerValue}\``
      : `cada vez que *${who}* diga *"${auto.triggerValue}"*`;
  const delayStr = auto.delayMs > 0 ? ` tras *${formatDurationCompact(auto.delayMs)}*` : '';
  let effectStr = '';
  switch (auto.effectType) {
    case 'remind_cd':
      effectStr = auto.delayMs > 0
        ? `recordar su CD${delayStr}`
        : 'programar aviso cuando se reinicie su CD';
      break;
    case 'remind_custom':
      effectStr = `recordar "${auto.effectPayload}"${delayStr}`;
      break;
    case 'run_command':
      effectStr = `ejecutar \`.${auto.effectPayload}\``;
      break;
    case 'reply_text':
      effectStr = `responder "${auto.effectPayload}"`;
      break;
    default:
      effectStr = auto.effectPayload;
      break;
  }
  return `*#${auto.id}* ${triggerStr} → *${effectStr}*${expirySuffix}`;
}

/**
 * Curated Spanish/English insult & hostility detector used ONLY when an admin
 * explicitly enables an `insult_mei` rule and a message is directed at Mei.
 */
const INSULT_REGEX =
  /\b(idiota|estupid[oa]|estúpido|estúpida|pendej[oa]|imbecil|imbécil|tarad[oa]|tont[oa]|inutil|inútil|basura|mierda|put[oa]|perra|maldit[oa]|callate|cállate|vete\s+a\s+la\s+mierda|chinga\s+tu|chupame|chúpame|hp|hdp|hij[oa]\s+de\s+puta|cabron|cabrón|maric[oa]n|maricón|babos[oa]|brut[oa]|bobo|boba|payas[oa]|estupida|estupido|fuck\s+you|stfu|bitch|stupid\s+bot|useless\s+bot|dumb\s+bot|trash\s+bot)\b/i;

function normalizeMatchText(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectInsultInText(rawText: string): boolean {
  if (!rawText.trim()) return false;
  return INSULT_REGEX.test(rawText);
}

export function formatAdminRuleSummary(
  rule: AdminRuleRecord,
  resolveUserLabel?: (userId: string) => string,
): string {
  const scope = rule.chatId === '*' ? 'Global' : 'Este chat';
  const who =
    rule.targetUserId === '*'
      ? 'cualquiera'
      : resolveUserLabel
        ? resolveUserLabel(rule.targetUserId)
        : rule.targetUserId;
  const actionStr =
    rule.actionType === 'kick'
      ? 'expulsar (`.kick`)'
      : `banear ${formatDurationCompact(rule.actionDurationMs)}`;

  switch (rule.ruleType) {
    case 'cmd_limit':
      return `*#${rule.id}* [${scope}] Si *${who}* usa \`.${rule.triggerValue}\` *${rule.thresholdCount}x* en *${formatDurationCompact(rule.windowMs)}* → *${actionStr}*`;
    case 'insult_mei':
      return `*#${rule.id}* [${scope}] Si *${who}* insulta a Mei → *${actionStr}*`;
    case 'keyword_trigger':
      return `*#${rule.id}* [${scope}] Si *${who}* dice *"${rule.triggerValue}"* → *${actionStr}*`;
  }
}

export class AutomationService {
  private readonly db: BotDatabase;
  private gacha?: GachaService;
  private readonly sandbox?: TempSandbox;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private transport: ReminderTransport | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private lastPruneAt = 0;

  constructor(options: AutomationServiceOptions) {
    this.db = options.db;
    this.gacha = options.gacha;
    this.sandbox = options.sandbox;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  }

  attachGacha(gacha: GachaService): void {
    this.gacha = gacha;
  }

  attachTransport(transport: ReminderTransport): void {
    this.transport = transport;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickReminders();
    }, this.tickIntervalMs);
    // Don't keep Node alive if everything else is shutting down
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // --- Admin Rules ---

  addAdminRule(params: {
    chatId: string;
    ruleType: AdminRuleType;
    targetUserId?: string;
    triggerValue?: string;
    thresholdCount?: number;
    windowMs?: number;
    actionType: AdminRuleActionType;
    actionDurationMs?: number;
    createdBy: string;
  }): { ok: true; rule: AdminRuleRecord } | { ok: false; reason: 'limit_reached' | 'invalid' } {
    const existing = this.db.listAdminRules();
    if (existing.length >= MAX_ACTIVE_ADMIN_RULES) {
      return { ok: false, reason: 'limit_reached' };
    }

    const rawTarget = (params.targetUserId ?? '*').trim();
    const targetUserId =
      !rawTarget || ['*', 'all', 'todos', 'cualquiera', 'anyone'].includes(rawTarget.toLowerCase())
        ? '*'
        : normalizeCanonicalUserId(rawTarget);

    let triggerValue = (params.triggerValue ?? '').trim();
    if (params.ruleType === 'cmd_limit') {
      triggerValue = triggerValue.replace(/^\.+/, '').toLowerCase();
      if (!/^[a-z0-9]{1,16}$/.test(triggerValue)) {
        return { ok: false, reason: 'invalid' };
      }
    } else if (params.ruleType === 'keyword_trigger') {
      triggerValue = triggerValue.slice(0, 80);
      if (triggerValue.length < 2) {
        return { ok: false, reason: 'invalid' };
      }
    } else {
      triggerValue = '';
    }

    const thresholdCount = Math.max(1, Math.min(100, Math.floor(params.thresholdCount ?? 1)));
    const windowMs = Math.max(
      60_000,
      Math.min(7 * 24 * 60 * 60 * 1000, Math.floor(params.windowMs ?? 24 * 60 * 60 * 1000)),
    );
    const actionDurationMs =
      params.actionType === 'ban'
        ? Math.max(30_000, Math.min(30 * 24 * 60 * 60 * 1000, Math.floor(params.actionDurationMs ?? 30 * 60 * 1000)))
        : 0;

    const rule = this.db.createAdminRule({
      chatId: params.chatId,
      ruleType: params.ruleType,
      targetUserId,
      triggerValue,
      thresholdCount,
      windowMs,
      actionType: params.actionType,
      actionDurationMs,
      createdBy: normalizeCanonicalUserId(params.createdBy),
      createdAt: this.now(),
    });

    return { ok: true, rule };
  }

  listAdminRules(chatId?: string): AdminRuleRecord[] {
    return this.db.listAdminRules(chatId);
  }

  deleteAdminRule(ruleId: number): boolean {
    if (!Number.isInteger(ruleId) || ruleId <= 0) return false;
    return this.db.deleteAdminRule(ruleId);
  }

  /**
   * Records a command execution and checks whether any active `cmd_limit` rule
   * has been reached by this user in this chat (or globally).
   */
  recordCommandAndCheckRules(
    chatId: string,
    userId: string,
    commandName: string,
  ): { triggered: AdminRuleRecord; count: number } | null {
    const now = this.now();
    const canonical = normalizeCanonicalUserId(userId);
    const cmd = commandName.replace(/^\.+/, '').toLowerCase();

    this.db.recordCommandUsage(chatId, canonical, cmd, now);

    // Opportunistic log pruning once per hour
    if (now - this.lastPruneAt > 60 * 60 * 1000) {
      this.lastPruneAt = now;
      this.db.pruneOldCommandUsageLogs(now - COMMAND_LOG_RETENTION_MS);
    }

    const rules = this.db.listAdminRules(chatId);
    for (const rule of rules) {
      if (rule.ruleType !== 'cmd_limit') continue;
      if (rule.triggerValue !== cmd) continue;
      if (rule.targetUserId !== '*' && rule.targetUserId !== canonical) continue;

      const since = now - rule.windowMs;
      const count = this.db.countCommandUsageSince(rule.chatId, canonical, cmd, since);
      if (count >= rule.thresholdCount) {
        return { triggered: rule, count };
      }
    }

    return null;
  }

  /**
   * Evaluates incoming chat text against active `insult_mei` and `keyword_trigger` rules.
   */
  checkMessageRules(params: {
    chatId: string;
    userId: string;
    text: string;
    directedAtMei: boolean;
  }): AdminRuleRecord | null {
    const canonical = normalizeCanonicalUserId(params.userId);
    const rules = this.db.listAdminRules(params.chatId);
    if (rules.length === 0) return null;

    const normalizedText = normalizeMatchText(params.text);
    const mentionsMeiByName = /\bmei\b/i.test(normalizedText);
    const addressedToMei = params.directedAtMei || mentionsMeiByName;

    for (const rule of rules) {
      if (rule.targetUserId !== '*' && rule.targetUserId !== canonical) {
        continue;
      }

      if (rule.ruleType === 'insult_mei') {
        if (addressedToMei && detectInsultInText(params.text)) {
          return rule;
        }
      } else if (rule.ruleType === 'keyword_trigger') {
        const needle = normalizeMatchText(rule.triggerValue);
        if (needle && normalizedText.includes(needle)) {
          return rule;
        }
      }
    }

    return null;
  }

  // --- User Reminders ---

  scheduleReminder(params: {
    chatId: string;
    userId: string;
    userJid: string;
    username: string;
    kind: UserReminderKind;
    message: string;
    delayMs: number;
  }):
    | { ok: true; reminder: UserReminderRecord }
    | { ok: false; reason: 'too_many' | 'invalid_delay' } {
    const canonical = normalizeCanonicalUserId(params.userId);
    const pending = this.db.listPendingUserReminders(canonical);
    // Deduplicate identical pending reminder for the same user & chat
    const cleanMsg = params.message
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    const duplicate = pending.find(
      (p) => p.chatId === params.chatId && p.kind === params.kind && p.message === cleanMsg,
    );
    if (duplicate) {
      return { ok: true, reminder: duplicate };
    }

    if (pending.length >= MAX_PENDING_REMINDERS_PER_USER) {
      return { ok: false, reason: 'too_many' };
    }

    if (
      !Number.isFinite(params.delayMs) ||
      params.delayMs < MIN_REMINDER_DELAY_MS ||
      params.delayMs > MAX_REMINDER_DELAY_MS
    ) {
      return { ok: false, reason: 'invalid_delay' };
    }

    const now = this.now();

    const reminder = this.db.createUserReminder({
      chatId: params.chatId,
      userId: canonical,
      userJid: params.userJid,
      username: params.username.slice(0, 40),
      kind: params.kind,
      message: cleanMsg || 'Recordatorio listo.',
      fireAt: now + Math.round(params.delayMs),
      createdAt: now,
    });

    return { ok: true, reminder };
  }

  listUserReminders(userId: string, chatId?: string): UserReminderRecord[] {
    return this.db.listPendingUserReminders(userId, chatId);
  }

  cancelUserReminder(userId: string, reminderId: number): boolean {
    if (!Number.isInteger(reminderId) || reminderId <= 0) return false;
    return this.db.deleteUserReminder(userId, reminderId);
  }

  async tickReminders(): Promise<number> {
    if (!this.transport || this.ticking) return 0;
    this.ticking = true;
    try {
      let sent = 0;
      const now = this.now();
      const due = this.db.claimDueRemindersAtomically(now, 20);

      for (const rem of due) {
        try {
          const mentionTag = (rem.userJid.split(':')[0] ?? rem.userJid).split('@')[0] ?? rem.username;
          const header = rem.chatId.endsWith('@g.us')
            ? `⏰ @${mentionTag} (*${rem.username}*): ${rem.message}`
            : `⏰ *Recordatorio:* ${rem.message}`;
          await this.transport.sendReminderText(
            rem.chatId,
            header,
            rem.chatId.endsWith('@g.us') ? [rem.userJid] : undefined,
          );
          sent += 1;
        } catch (err) {
          this.logger.warn(
            { reminderId: rem.id, chatId: rem.chatId, err: err instanceof Error ? err.message : 'unknown' },
            'Failed to deliver scheduled reminder',
          );
        }
      }

      sent += await this.tickProactiveAutomations(now);
      return sent;
    } finally {
      this.ticking = false;
    }
  }

  private async tickProactiveAutomations(now: number): Promise<number> {
    if (!this.transport) return 0;
    let triggered = 0;

    // 1) Periodic custom reminders
    const periodics = this.db.listUserAutomations({ triggerType: 'periodic', now });
    for (const auto of periodics) {
      const interval = Math.max(60_000, auto.delayMs || 3_600_000);
      if (now - auto.lastRunAt < interval) continue;
      this.db.updateUserAutomationLastRun(auto.id, now);
      try {
        const mentionTag = (auto.userJid.split(':')[0] ?? auto.userJid).split('@')[0] ?? auto.username;
        const text = auto.chatId.endsWith('@g.us')
          ? `🔁 @${mentionTag} (*${auto.username}*): ${auto.effectPayload}`
          : `🔁 *Aviso automático:* ${auto.effectPayload}`;
        await this.transport.sendReminderText(
          auto.chatId,
          text,
          auto.chatId.endsWith('@g.us') ? [auto.userJid] : undefined,
        );
        triggered += 1;
      } catch (err) {
        this.logger.warn({ autoId: auto.id, err: err instanceof Error ? err.message : 'unknown' }, 'Periodic automation send failed');
      }
    }

    if (!this.gacha) return triggered;

    // 2) Persistent Cooldown Watchers (`cd_watcher` — notifies user every time their .r or .c finishes cooling down)
    const watchers = this.db.listUserAutomations({ triggerType: 'cd_watcher', now });
    for (const auto of watchers) {
      if (!auto.chatId.endsWith('@g.us')) continue;
      const state = this.db.getUserGachaState(auto.chatId, auto.ownerUserId, GACHA_MAX_ROLLS);
      const rollReadyAt = state.lastRollReset > 0 ? state.lastRollReset + GACHA_ROLL_WINDOW_MS : 0;
      const claimReadyAt = state.lastClaimAt > 0 ? state.lastClaimAt + GACHA_CLAIM_COOLDOWN_MS : 0;

      const readyLabels: string[] = [];
      if (state.lastRollReset > 0 && now >= rollReadyAt && rollReadyAt > auto.lastRunAt) {
        readyLabels.push('tus tiradas (`.r`)');
      }
      if (state.lastClaimAt > 0 && now >= claimReadyAt && claimReadyAt > auto.lastRunAt) {
        readyLabels.push('tu reclamo gratis (`.c`)');
      }
      if (readyLabels.length === 0) continue;

      this.db.updateUserAutomationLastRun(auto.id, now);
      try {
        const mentionTag = (auto.userJid.split(':')[0] ?? auto.userJid).split('@')[0] ?? auto.username;
        await this.transport.sendReminderText(
          auto.chatId,
          `⏰ @${mentionTag} (*${auto.username}*): ya tienes ${readyLabels.join(' y ')} listo otra vez!`,
          [auto.userJid],
        );
        triggered += 1;
      } catch (err) {
        this.logger.warn({ autoId: auto.id, err: err instanceof Error ? err.message : 'unknown' }, 'CD watcher notification failed');
      }
    }

    // 3) Autonomous User Roll Loops (`auto_roll` — rolls user's 3 cards automatically whenever ready & notifies them)
    const autoRolls = this.db.listUserAutomations({ triggerType: 'auto_roll', now });
    for (const auto of autoRolls) {
      if (!auto.chatId.endsWith('@g.us')) continue;
      // Minimum 15m spacing even if admin No-CD mode is toggled on
      if (auto.lastRunAt > 0 && now - auto.lastRunAt < GACHA_ROLL_WINDOW_MS) continue;

      const cd = this.gacha.getCooldownStatus(auto.chatId, auto.ownerUserId);
      if (cd.rollsLeft < GACHA_MAX_ROLLS && !cd.noCdMode) continue;

      this.db.updateUserAutomationLastRun(auto.id, now);
      try {
        const rolledItems: Array<{ msgId: string | null; card: import('../db/database.ts').GachaCardCacheRecord }> = [];
        const seen = new Set<number>();

        for (let i = 0; i < GACHA_MAX_ROLLS; i += 1) {
          const outcome = await this.gacha.rollCard(auto.chatId, auto.ownerUserId, seen);
          if (outcome.status !== 'rolled') break;
          seen.add(outcome.card.malId);

          const caption = formatCardRollCaption({
            card: outcome.card,
            rollerName: auto.username,
            rollIndex: i + 1,
            totalRolls: GACHA_MAX_ROLLS,
            isAutoRoll: true,
          });
          const framedImage = await frameCardImageWithRarity(
            outcome.imageBuffer,
            outcome.card.rarity,
            this.sandbox,
          );

          let effectiveMsgId: string;
          if (this.transport.sendGroupImage) {
            const sentId = await this.transport.sendGroupImage(auto.chatId, framedImage, caption);
            if (!sentId) {
              this.logger.warn(
                { autoId: auto.id, user: auto.ownerUserId, card: outcome.card.name },
                'Auto-roll image send returned null; skipping phantom drop registration',
              );
              continue;
            }
            effectiveMsgId = sentId;
          } else {
            effectiveMsgId = `auto_${auto.id}_${now}_${i}`;
          }
          this.gacha.registerActiveDrop({
            messageId: effectiveMsgId,
            chatId: auto.chatId,
            card: outcome.card,
            rollerPhone: auto.ownerUserId,
          });
          rolledItems.push({ msgId: effectiveMsgId, card: outcome.card });
        }

        if (rolledItems.length > 0) {
          let claimedLine = '';
          if (auto.effectPayload === 'claim') {
            const freshCd = this.gacha.getCooldownStatus(auto.chatId, auto.ownerUserId);
            if (freshCd.claimReady) {
              const best = [...rolledItems].sort(
                (a, b) =>
                  rarityRank(b.card.rarity) - rarityRank(a.card.rarity) ||
                  b.card.value - a.card.value,
              )[0];
              if (best?.msgId) {
                const claimRes = this.gacha.claimDrop({
                  messageId: best.msgId,
                  chatId: auto.chatId,
                  claimerPhone: auto.ownerUserId,
                });
                if (claimRes.status === 'claimed') {
                  const rInfo = getRarityInfo(claimRes.card.rarity);
                  claimedLine = `\n🎉 Y te reclamé automáticamente la mejor: ${rInfo.emoji} *${claimRes.card.name}* (*${rInfo.label}*).`;
                }
              }
            }
          }

          const mentionTag = (auto.userJid.split(':')[0] ?? auto.userJid).split('@')[0] ?? auto.username;
          const summary = rolledItems
            .map((it) => `${getRarityInfo(it.card.rarity).emoji} *${it.card.name}*`)
            .join(', ');
          await this.transport.sendReminderText(
            auto.chatId,
            `🤖🎲 @${mentionTag} (*${auto.username}*), hice tus *${rolledItems.length} tiradas automáticas*: salieron ${summary}.${claimedLine}`,
            [auto.userJid],
          );
          triggered += 1;
        }
      } catch (err) {
        this.logger.warn(
          { autoId: auto.id, user: auto.ownerUserId, err: err instanceof Error ? err.message : 'unknown' },
          'Auto-roll automation failed on this tick',
        );
      }
    }

    return triggered;
  }

  // --- Universal Persistent Automations (loops/triggers across all bot functions) ---

  addUserAutomation(params: {
    chatId: string;
    ownerUserId: string;
    targetUserId: string;
    userJid?: string;
    username?: string;
    triggerType: AutomationTriggerType;
    triggerValue: string;
    delayMs?: number;
    effectType: AutomationEffectType;
    effectPayload?: string;
    durationMs?: number; // 0 or undefined = indefinite
    initialLastRunAt?: number;
    isAdminCreator?: boolean;
  }): { ok: true; automation: UserAutomationRecord } | { ok: false; reason: 'limit_reached' | 'invalid' } {
    const now = this.now();
    const owner = normalizeCanonicalUserId(params.ownerUserId);
    const existing = this.db.listUserAutomations({ ownerUserId: owner, now });

    // Replace existing identical singleton loop (auto_roll or cd_watcher in same chat) cleanly instead of duplicating!
    if (params.triggerType === 'auto_roll' || params.triggerType === 'cd_watcher') {
      for (const prev of existing) {
        if (prev.chatId === params.chatId && prev.triggerType === params.triggerType) {
          this.db.deleteUserAutomation(prev.id, owner);
        }
      }
    } else if (!params.isAdminCreator && existing.length >= MAX_ACTIVE_AUTOMATIONS_PER_USER) {
      return { ok: false, reason: 'limit_reached' };
    }

    let triggerValue = params.triggerValue.trim();
    if (params.triggerType === 'on_command') {
      triggerValue = triggerValue.replace(/^\.+/, '').toLowerCase();
      if (!/^[a-z0-9]{1,16}$/.test(triggerValue)) {
        return { ok: false, reason: 'invalid' };
      }
    } else if (params.triggerType === 'on_keyword') {
      triggerValue = triggerValue.slice(0, 80);
      if (triggerValue.length < 2) {
        return { ok: false, reason: 'invalid' };
      }
    } else {
      triggerValue = params.triggerType;
    }

    let payload = (params.effectPayload ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
    if (params.effectType === 'run_command') {
      payload = payload.replace(/^\.+/, '').toLowerCase();
      if (!SAFE_AUTO_RUN_COMMANDS.has(payload)) {
        return { ok: false, reason: 'invalid' };
      }
    } else if (params.effectType === 'remind_cd') {
      const low = payload.toLowerCase();
      payload = low === 'roll' || low === 'r' ? 'roll' : low === 'claim' || low === 'c' ? 'claim' : 'all';
    } else if (params.effectType === 'roll_cards') {
      payload = payload.toLowerCase() === 'claim' ? 'claim' : 'roll_only';
    } else if (params.effectType === 'watch_cd') {
      payload = 'all';
    } else if (params.effectType === 'remind_custom' || params.effectType === 'reply_text') {
      if (!payload) {
        return { ok: false, reason: 'invalid' };
      }
    }

    const delayMs =
      typeof params.delayMs === 'number' && Number.isFinite(params.delayMs) && params.delayMs > 0
        ? Math.min(MAX_REMINDER_DELAY_MS, Math.max(MIN_REMINDER_DELAY_MS, Math.round(params.delayMs)))
        : 0;

    const expiresAt =
      typeof params.durationMs === 'number' && Number.isFinite(params.durationMs) && params.durationMs > 0
        ? now + Math.min(MAX_REMINDER_DELAY_MS, Math.round(params.durationMs))
        : 0;

    const targetUserId = params.isAdminCreator ? params.targetUserId : owner;

    const automation = this.db.createUserAutomation({
      chatId: params.chatId,
      ownerUserId: owner,
      targetUserId,
      userJid: params.userJid ?? `${owner}@s.whatsapp.net`,
      username: params.username ?? owner,
      triggerType: params.triggerType,
      triggerValue,
      delayMs,
      effectType: params.effectType,
      effectPayload: payload,
      expiresAt,
      lastRunAt: params.initialLastRunAt ?? 0,
      createdAt: now,
    });

    return { ok: true, automation };
  }

  listUserAutomations(filters?: {
    chatId?: string;
    ownerUserId?: string;
  }): UserAutomationRecord[] {
    return this.db.listUserAutomations({ ...filters, now: this.now() });
  }

  deleteUserAutomation(automationId: number, ownerUserId?: string): boolean {
    if (!Number.isInteger(automationId) || automationId <= 0) return false;
    return this.db.deleteUserAutomation(automationId, ownerUserId);
  }

  clearUserAutomations(ownerUserId: string, chatId?: string): number {
    return this.db.deleteAllUserAutomations(ownerUserId, chatId);
  }

  findMatchingCommandAutomations(
    chatId: string,
    userId: string,
    commandName: string,
  ): UserAutomationRecord[] {
    const canonical = normalizeCanonicalUserId(userId);
    const cmd = commandName.replace(/^\.+/, '').toLowerCase();
    const autos = this.db.listUserAutomations({ chatId, triggerType: 'on_command' });
    return autos.filter(
      (a) => a.triggerValue === cmd && (a.targetUserId === '*' || a.targetUserId === canonical),
    );
  }

  findMatchingKeywordAutomations(
    chatId: string,
    userId: string,
    text: string,
  ): UserAutomationRecord[] {
    const canonical = normalizeCanonicalUserId(userId);
    const normalized = normalizeMatchText(text);
    if (!normalized) return [];
    const autos = this.db.listUserAutomations({ chatId, triggerType: 'on_keyword' });
    return autos.filter(
      (a) =>
        (a.targetUserId === '*' || a.targetUserId === canonical) &&
        normalized.includes(normalizeMatchText(a.triggerValue)),
    );
  }
}
