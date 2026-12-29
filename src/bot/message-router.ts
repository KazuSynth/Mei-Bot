import type { Logger } from 'pino';
import type { BinaryStatus } from '../config/config.ts';
import { normalizeCanonicalUserId, type AdminRuleRecord } from '../db/database.ts';
import type { AuthService } from '../security/auth-service.ts';
import type { TempSandbox } from '../security/temp-sandbox.ts';
import { extractUrlFromArgs, VideoPlatform } from '../security/url-validator.ts';
import {
  formatAdminRuleSummary,
  formatUserAutomationSummary,
  type AutomationService,
} from '../services/automation-service.ts';
import {
  formatCardInspectCaption,
  formatCardRollCaption,
  formatInventoryMessage,
  formatTradeProposalMessage,
  frameCardImageWithRarity,
} from '../services/card-formatter.ts';
import {
  formatDurationCompact,
  GACHA_CPAY_COST,
  GACHA_MAX_ROLLS,
  getRarityInfo,
  MEI_BOT_PLAYER_ID,
  parseRarityFilter,
  type GachaService,
} from '../services/gacha-service.ts';
import type { GeminiChatService } from '../services/gemini-service.ts';
import {
  inferFallbackActionsFromPrompt,
  isAdminAiAction,
  isCardOrBotTopic,
  parseMeiAiActions,
  type MeiAiAction,
} from '../services/mei-actions.ts';
import type { MeiAutonomousPlayer } from '../services/mei-autonomous-player.ts';
import { MEI_MESSAGES } from '../services/mei-persona.ts';
import type { StickerService } from '../services/sticker-service.ts';
import type { VideoDownloaderService } from '../services/video-downloader.ts';
import { SlidingWindowLimiter } from '../utils/concurrency.ts';
import { AppError } from '../utils/errors.ts';
import { CommandName, parseCommand, parseFlexibleDurationMs } from './command-parser.ts';

export type IncomingMediaSlot = 'none' | 'image' | 'video' | 'audio';

export interface StickerSendOptions {
  isAnimated?: boolean;
  sound?: Buffer;
  soundDurationSeconds?: number;
}

export interface IncomingBotMessage {
  chatId: string;
  senderId: string;
  senderAltId?: string;
  senderPushName?: string;
  isFromBotAccount: boolean;
  isGroup: boolean;
  isReplyToBot: boolean;
  isMentionedBot: boolean;
  botMentionTokens: string[];
  mentionedJids: string[];
  quotedSenderId?: string;
  quotedMessageId?: string;
  quotedText?: string;
  text: string;
  directMediaKind: IncomingMediaSlot;
  quotedMediaKind: IncomingMediaSlot;
  downloadDirectMedia: () => Promise<Buffer | null>;
  downloadQuotedMedia: () => Promise<Buffer | null>;
  getProfilePicture: (target: 'bot' | 'sender') => Promise<Buffer | null>;
  getGroupName: (groupId: string) => Promise<string | null>;
  resolveGroupParticipantPhone?: (groupId: string, jid: string) => Promise<string | null>;
  isBotGroupAdmin?: (groupId: string) => Promise<boolean>;
  kickGroupParticipant?: (groupId: string, targetJidOrPhone: string) => Promise<{ ok: boolean; reason?: string }>;
  addGroupParticipant?: (groupId: string, phoneDigits: string) => Promise<{ ok: boolean; status?: string; reason?: string }>;
  leaveGroup: (groupId: string) => Promise<void>;
  sendMessageToChat: (chatId: string, text: string, quotedMessageId?: string) => Promise<void>;
  replyText: (text: string, mentions?: string[]) => Promise<void>;
  replyImage: (image: Buffer, caption: string, mentions?: string[]) => Promise<string | null | void>;
  replySticker: (webp: Buffer, options?: StickerSendOptions) => Promise<void>;
  replyVideo: (mp4: Buffer, caption?: string) => Promise<void>;
  sendTyping: (active: boolean) => Promise<void>;
  tryDeleteIncoming: () => Promise<void>;
}

export interface GroupParticipantEvent {
  groupId: string;
  groupName: string;
  action: 'add' | 'remove';
  participantJid: string;
  participantDisplayTag: string;
  getProfilePicture: () => Promise<Buffer | null>;
  sendText: (text: string, mentions?: string[]) => Promise<void>;
  sendImage: (image: Buffer, caption: string, mentions?: string[]) => Promise<void>;
}

export interface MessageRouterOptions {
  auth: AuthService;
  gemini: GeminiChatService;
  stickers: StickerService;
  videos: VideoDownloaderService;
  gacha?: GachaService;
  autonomousPlayer?: MeiAutonomousPlayer;
  automation?: AutomationService;
  tempSandbox?: TempSandbox;
  logger: Logger;
  startedAt: number;
  getBinariesStatus: () => BinaryStatus;
}

interface PendingSoundStickerPart {
  kind: 'visual' | 'audio';
  buffer: Buffer;
  expiresAt: number;
}

interface RecentSenderMediaRef {
  kind: IncomingMediaSlot;
  download: () => Promise<Buffer | null>;
  expiresAt: number;
}

const PENDING_SOUND_PART_TTL_MS = 3 * 60 * 1000; // 3 minutes

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripBotMentions(rawText: string, tokens: string[]): string {
  let cleaned = rawText;
  for (const token of tokens) {
    if (!token) continue;
    const pattern = new RegExp(`@${escapeRegex(token)}\\b`, 'gi');
    cleaned = cleaned.replace(pattern, ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

const TEMP_BAN_DURATION_MS = 30 * 60 * 1000; // 30 minutes temporary bot ban

function formatUserIdLabel(userId: string): string {
  return /^\d{7,15}$/.test(userId) ? `+${userId}` : userId;
}

function formatChatLabel(chatId: string, groupName?: string | null): string {
  if (chatId.endsWith('@g.us')) {
    return groupName ? `👥 ${groupName} (${chatId})` : `👥 Grupo (${chatId})`;
  }
  const user = (chatId.split(':')[0] ?? chatId).split('@')[0] ?? chatId;
  return `👤 +${user}`;
}

export class MessageRouter {
  private readonly auth: AuthService;
  private readonly gemini: GeminiChatService;
  private readonly stickers: StickerService;
  private readonly videos: VideoDownloaderService;
  private readonly gacha?: GachaService;
  private readonly autonomousPlayer?: MeiAutonomousPlayer;
  private readonly automation?: AutomationService;
  private readonly tempSandbox?: TempSandbox;
  private readonly logger: Logger;
  private readonly startedAt: number;
  private readonly getBinariesStatus: () => BinaryStatus;

  // Per-sender rate limiters (defense against spam / quota exhaustion)
  private readonly commandLimiter = new SlidingWindowLimiter(10, 60_000);
  private readonly heavyLimiter = new SlidingWindowLimiter(4, 60_000);

  // Short-lived in-memory staging for 2-step `.sa` (image/sticker + voice note/audio)
  private readonly pendingSoundParts = new Map<string, PendingSoundStickerPart>();
  // Lazy 3-minute reference to each user's most recent media in a chat so "@Mei hazlo sticker" works without quoting
  private readonly recentMediaBySender = new Map<string, RecentSenderMediaRef>();

  constructor(options: MessageRouterOptions) {
    this.auth = options.auth;
    this.gemini = options.gemini;
    this.stickers = options.stickers;
    this.videos = options.videos;
    this.gacha = options.gacha;
    this.autonomousPlayer = options.autonomousPlayer;
    this.automation = options.automation;
    this.tempSandbox = options.tempSandbox;
    this.logger = options.logger;
    this.startedAt = options.startedAt;
    this.getBinariesStatus = options.getBinariesStatus;
  }

  isChatAuthorized(chatId: string): boolean {
    return this.auth.isAuthorized(chatId);
  }

  async handleGroupParticipantEvent(event: GroupParticipantEvent): Promise<void> {
    if (!this.auth.isAuthorized(event.groupId)) {
      return;
    }

    const caption =
      event.action === 'add'
        ? MEI_MESSAGES.welcome(event.participantDisplayTag, event.groupName)
        : MEI_MESSAGES.farewell(event.participantDisplayTag, event.groupName);

    const mentions = [event.participantJid];
    try {
      const profilePic = await event.getProfilePicture();
      if (profilePic && profilePic.length > 0) {
        await event.sendImage(profilePic, caption, mentions);
      } else {
        await event.sendText(caption, mentions);
      }
    } catch (err) {
      this.logger.warn(
        { groupId: event.groupId, action: event.action, err: err instanceof Error ? err.message : 'unknown' },
        'Failed to send group welcome/farewell message',
      );
    }
  }

  async handleMessage(msg: IncomingBotMessage): Promise<void> {
    const command = parseCommand(msg.text);

    // 1) Admin commands are allowed for verified admins from ANY chat
    if (
      command?.name === CommandName.Admin ||
      command?.name === CommandName.Ls ||
      command?.name === CommandName.IaOff ||
      command?.name === CommandName.IaOn ||
      command?.name === CommandName.NoCd ||
      command?.name === CommandName.Ban ||
      command?.name === CommandName.Unban ||
      command?.name === CommandName.Kick ||
      command?.name === CommandName.Add ||
      command?.name === CommandName.Rules
    ) {
      const isAdmin = this.auth.isAdmin(msg.senderId, msg.isFromBotAccount, msg.senderAltId);
      if (!isAdmin) {
        if (this.auth.isAuthorized(msg.chatId)) {
          await msg.replyText(MEI_MESSAGES.adminOnly());
        }
        return;
      }
      try {
        if (command.name === CommandName.IaOff) {
          await this.handleGlobalAiToggle(msg, false);
        } else if (command.name === CommandName.IaOn) {
          await this.handleGlobalAiToggle(msg, true);
        } else if (command.name === CommandName.NoCd) {
          await this.handleGachaNoCdToggle(msg, command.args);
        } else if (command.name === CommandName.Ban) {
          await this.handleFlexibleBanCommand(msg, command.args);
        } else if (command.name === CommandName.Unban) {
          await this.handleUnbanCommand(msg, command.args);
        } else if (command.name === CommandName.Kick) {
          await this.handleKickCommand(msg, command.args);
        } else if (command.name === CommandName.Add) {
          await this.handleAddCommand(msg, command.args);
        } else if (command.name === CommandName.Rules) {
          await this.handleRulesCommand(msg, command.args);
        } else if (command.name === CommandName.Ls) {
          await msg.replyText(this.buildUsersListPanel());
        } else {
          await this.handleAdminCommand(msg, command.args);
        }
      } catch (err) {
        await this.handleError(msg, err);
      }
      return;
    }

    // 2) `.start` is allowed before chat authorization (unless blocked by admin)
    if (command?.name === CommandName.Start) {
      await this.handleStartCommand(msg, command.args);
      return;
    }

    // 3) Silently ignore unauthorized chats (zero information leak / zero quota burn)
    if (!this.auth.isAuthorized(msg.chatId)) {
      return;
    }

    if (msg.isGroup && !msg.isFromBotAccount) {
      this.autonomousPlayer?.noteGroupActivity(msg.chatId);
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }

    try {
      if (command) {
        this.commandLimiter.consume(`cmd:${canonicalUserId}`);

        // Enforce 30-minute temporary per-user bot ban before any command (except `.stop`)
        if (command.name !== CommandName.Stop) {
          const activeBan = this.gemini.getActiveUserBan(msg.senderId, msg.senderAltId);
          if (activeBan) {
            const remainingMins = Math.max(
              1,
              Math.ceil((activeBan.bannedUntil - this.gemini.getNow()) / 60_000),
            );
            await msg.replyText(MEI_MESSAGES.userTempBanned(remainingMins));
            return;
          }
        }

        // First-time registration gate: `.user` is the ONLY command to register a user.
        // Every other command (`.s`, `.sa`, `.tk`, `.x`, `.yt`, `.chat`, `.help`, etc.) requires a
        // registered persistent single-word username bound to the sender's phone number.
        if (
          command.name !== CommandName.User &&
          command.name !== CommandName.Stop &&
          !this.gemini.isUserRegistered(msg.senderId, msg.senderAltId)
        ) {
          await msg.replyText(MEI_MESSAGES.registrationRequired());
          return;
        }

        // Enforce deterministic admin `cmd_limit` rules (never punishes verified admins/bot)
        if (
          this.automation &&
          command.name !== CommandName.Stop &&
          command.name !== CommandName.User &&
          !this.auth.isAdmin(msg.senderId, msg.isFromBotAccount, msg.senderAltId)
        ) {
          const hit = this.automation.recordCommandAndCheckRules(
            msg.chatId,
            canonicalUserId,
            command.name,
          );
          if (hit) {
            await this.applyTriggeredAdminRule(
              msg,
              canonicalUserId,
              hit.triggered,
              `usó \`.${hit.triggered.triggerValue}\` ${hit.count}x en ${formatDurationCompact(hit.triggered.windowMs)}`,
            );
            return;
          }
        }

        await this.dispatchCommand(msg, command.name, command.args);
        return;
      }

      // 4) Ambient group memory + deterministic message rules + AI conversation routing
      const trimmed = msg.text.trim();
      if (!trimmed) {
        return;
      }

      if (
        this.automation &&
        !msg.isFromBotAccount &&
        !this.auth.isAdmin(msg.senderId, msg.isFromBotAccount, msg.senderAltId)
      ) {
        const triggered = this.automation.checkMessageRules({
          chatId: msg.chatId,
          userId: canonicalUserId,
          text: trimmed,
          directedAtMei: msg.isMentionedBot || msg.isReplyToBot || !msg.isGroup,
        });
        if (triggered) {
          const reason =
            triggered.ruleType === 'insult_mei'
              ? 'insultó a Mei'
              : `dijo la frase prohibida "${triggered.triggerValue}"`;
          await this.applyTriggeredAdminRule(msg, canonicalUserId, triggered, reason);
          return;
        }
      }

      if (this.automation && !msg.isFromBotAccount) {
        await this.runMatchingKeywordAutomations(msg, canonicalUserId, trimmed);
      }

      if (msg.isGroup) {
        if (!msg.isMentionedBot && !msg.isReplyToBot) {
          // Listen silently like a real group member without granting unregistered AI permission
          this.gemini.recordAmbientMessage(msg.chatId, trimmed, {
            userId: msg.senderId,
            senderAltId: msg.senderAltId,
            pushName: msg.senderPushName,
            isGroup: true,
          });
          return;
        }
        if (!this.gemini.isGlobalAiEnabled()) {
          return;
        }
        const activeBan = this.gemini.getActiveUserBan(msg.senderId, msg.senderAltId);
        if (activeBan) {
          const remainingMins = Math.max(
            1,
            Math.ceil((activeBan.bannedUntil - this.gemini.getNow()) / 60_000),
          );
          await msg.replyText(MEI_MESSAGES.userTempBanned(remainingMins));
          return;
        }
        if (!this.gemini.isUserRegistered(msg.senderId, msg.senderAltId)) {
          await msg.replyText(MEI_MESSAGES.registrationRequiredForAi());
          return;
        }
        this.commandLimiter.consume(`chat:${canonicalUserId}`);
        const prompt = stripBotMentions(trimmed, msg.botMentionTokens);
        if (!prompt) {
          await msg.replyText(MEI_MESSAGES.mentionGreeting());
          return;
        }
        await this.runGeminiTurn(msg, prompt);
        return;
      }

      if (!this.gemini.isGlobalAiEnabled()) {
        return;
      }

      if (this.gemini.isActiveSession(msg.chatId) || msg.isMentionedBot || msg.isReplyToBot) {
        const activeBan = this.gemini.getActiveUserBan(msg.senderId, msg.senderAltId);
        if (activeBan) {
          const remainingMins = Math.max(
            1,
            Math.ceil((activeBan.bannedUntil - this.gemini.getNow()) / 60_000),
          );
          await msg.replyText(MEI_MESSAGES.userTempBanned(remainingMins));
          return;
        }
        if (!this.gemini.isUserRegistered(msg.senderId, msg.senderAltId)) {
          await msg.replyText(MEI_MESSAGES.registrationRequiredForAi());
          return;
        }
        this.commandLimiter.consume(`chat:${canonicalUserId}`);
        const prompt = stripBotMentions(trimmed, msg.botMentionTokens) || trimmed;
        await this.runGeminiTurn(msg, prompt);
      }
    } catch (err) {
      await this.handleError(msg, err);
    }
  }

  private async handleStartCommand(msg: IncomingBotMessage, args: string): Promise<void> {
    const outcome = this.auth.handleStart({
      chatId: msg.chatId,
      senderId: msg.senderId,
      isGroup: msg.isGroup,
      secretInput: args || undefined,
    });

    switch (outcome.status) {
      case 'blocked':
        await msg.replyText(MEI_MESSAGES.blockedStart());
        return;
      case 'already_authorized':
        await msg.replyText(MEI_MESSAGES.alreadyAuthorized());
        return;
      case 'otp_issued':
        await msg.replyText(MEI_MESSAGES.otpIssued(outcome.expiresInSeconds, msg.isGroup));
        return;
      case 'authorized':
        if (outcome.shouldDeleteSecretMessage) {
          await msg.tryDeleteIncoming();
        }
        await msg.replyText(MEI_MESSAGES.authorizedSuccess());
        return;
      case 'rejected':
        if (args) {
          await msg.tryDeleteIncoming();
        }
        await msg.replyText(
          MEI_MESSAGES.authRejected(
            outcome.remainingAttempts,
            outcome.reason === 'group_static_password_blocked',
          ),
        );
        return;
      case 'locked':
        await msg.replyText(MEI_MESSAGES.authLocked(outcome.retryAfterSeconds));
        return;
    }
  }

  private async handleAdminCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      await msg.replyText(await this.buildAdminPanel(msg));
      return;
    }

    const parts = trimmed.split(/\s+/);
    const sub = (parts[0] ?? '').toLowerCase();
    const targetArg = parts.slice(1).join(' ').trim();

    if (sub === 'ls' || sub === '.ls' || sub === 'users' || sub === 'usuarios') {
      await msg.replyText(this.buildUsersListPanel());
      return;
    }

    if (['borraruser', 'deluser', 'rmuser', 'eliminaruser', 'quitaruser'].includes(sub)) {
      const target = await this.resolveRegisteredUserTarget(msg, targetArg);
      if (!target) {
        await msg.replyText(
          'Indica que usuario borrar: `.admin borraruser <nº | username | telefono>` (usa `.ls` para ver la lista).',
        );
        return;
      }

      const isPrincipal = this.auth.isPrincipalAdmin(
        msg.senderId,
        msg.isFromBotAccount,
        msg.senderAltId,
      );
      if (!isPrincipal && this.auth.isPrincipalTarget(target.userId)) {
        await msg.replyText('No puedes borrar el usuario del admin principal.');
        return;
      }

      const deleted = this.gemini.deleteRegisteredUser(target.userId);
      if (!deleted) {
        await msg.replyText(`No encontre ningun usuario registrado para *${target.label}*.`);
        return;
      }
      await msg.replyText(
        `Listo, borre el usuario *${target.label}* (${formatUserIdLabel(target.userId)}). Ya no tiene permiso de IA y su username quedo libre.`,
      );
      return;
    }

    if (sub === 'ban') {
      await this.handleFlexibleBanCommand(msg, targetArg);
      return;
    }

    if (['ban30', 'ban30m', 'banuser', 'tempban', 'mute'].includes(sub)) {
      await this.handleFlexibleBanCommand(msg, targetArg, TEMP_BAN_DURATION_MS);
      return;
    }

    if (['unban', 'unbanuser', 'desbanear', 'unban30', 'unmute'].includes(sub)) {
      await this.handleUnbanCommand(msg, targetArg);
      return;
    }

    if (sub === 'iaoff' || sub === '.iaoff') {
      await this.handleGlobalAiToggle(msg, false);
      return;
    }

    if (sub === 'iaon' || sub === '.iaon') {
      await this.handleGlobalAiToggle(msg, true);
      return;
    }

    if (sub === 'nocd' || sub === '.nocd') {
      await this.handleGachaNoCdToggle(msg, targetArg);
      return;
    }

    if (['quitar', 'block', 'revoke', 'eliminar', 'remove'].includes(sub)) {
      const targetJid = this.resolveRevokeTarget(msg, targetArg);
      if (!targetJid) {
        await msg.replyText(
          '⚠️ Indica a qué contacto o grupo quitarle permisos.\nEjemplos:\n• `.admin quitar 1` (número de la lista)\n• `.admin quitar 5491122334455`\n• `.admin quitar` respondiendo a un mensaje o dentro de un grupo.',
        );
        return;
      }

      const isPrincipal = this.auth.isPrincipalAdmin(
        msg.senderId,
        msg.isFromBotAccount,
        msg.senderAltId,
      );
      if (!isPrincipal && this.auth.isPrincipalTarget(targetJid)) {
        await msg.replyText('No puedes quitarle permisos al admin principal.');
        return;
      }

      this.gemini.endChat(targetJid);
      this.auth.revokeAndBlockChat(targetJid, msg.senderId);

      const isGroupTarget = targetJid.endsWith('@g.us');
      if (isGroupTarget) {
        const groupName = await msg.getGroupName(targetJid);
        try {
          await msg.sendMessageToChat(targetJid, MEI_MESSAGES.adminGroupLeaving());
        } catch {
          // Best-effort farewell before leaving
        }

        let leftOk = true;
        try {
          await msg.leaveGroup(targetJid);
        } catch (err) {
          leftOk = false;
          this.logger.warn(
            { groupId: targetJid, err: err instanceof Error ? err.message : 'unknown' },
            'Failed to leave group automatically after revoking permissions',
          );
        }

        if (msg.chatId !== targetJid) {
          const label = formatChatLabel(targetJid, groupName);
          const leaveNote = leftOk
            ? 'y me salí automáticamente del grupo 👋'
            : '(permisos revocados/bloqueados, pero no pude salirme automáticamente del grupo).';
          await msg.replyText(`✅ Permisos revocados y bloqueados para ${label} ${leaveNote}`);
        }
        return;
      }

      const label = formatChatLabel(targetJid);
      await msg.replyText(
        `✅ Permisos revocados para ${label}.\nYa no puede usar el bot ni volver a activarlo con \`.start\`.`,
      );
      return;
    }

    if (['permitir', 'allow', 'unban', 'desbloquear'].includes(sub)) {
      const targetJid = this.resolveUnblockTarget(msg, targetArg);
      if (!targetJid) {
        await msg.replyText(
          '⚠️ Indica qué contacto o grupo desbloquear.\nEjemplos:\n• `.admin permitir B1`\n• `.admin permitir 5491122334455`',
        );
        return;
      }

      const removed = this.auth.unblockChat(targetJid);
      const label = formatChatLabel(targetJid);
      if (!removed) {
        await msg.replyText(`ℹ️ ${label} no estaba en la lista de bloqueados.`);
        return;
      }
      await msg.replyText(`✅ ${label} desbloqueado. Ahora puede volver a usar \`.start\`.`);
      return;
    }

    if (sub === 'add' || sub === 'addadmin' || sub === 'daradmin') {
      const isPrincipal = this.auth.isPrincipalAdmin(
        msg.senderId,
        msg.isFromBotAccount,
        msg.senderAltId,
      );
      if (!isPrincipal) {
        await msg.replyText(MEI_MESSAGES.principalAdminOnly());
        return;
      }

      const targetPhoneOrJid = this.resolveAdminTargetPhone(msg, targetArg);
      const added = targetPhoneOrJid ? this.auth.addAdminNumber(targetPhoneOrJid) : null;
      if (!added) {
        await msg.replyText(
          'Indica a quien darle admin: `.admin add 5491122334455`, `.admin add @usuario` o responde a su mensaje con `.admin add`.',
        );
        return;
      }
      await msg.replyText(`Listo, *+${added}* ahora tiene permisos de admin (sin poder dar ni quitar otros admins).`);
      return;
    }

    if (['quitaradmin', 'deladmin', 'removeadmin', 'rmadmin'].includes(sub)) {
      const isPrincipal = this.auth.isPrincipalAdmin(
        msg.senderId,
        msg.isFromBotAccount,
        msg.senderAltId,
      );
      if (!isPrincipal) {
        await msg.replyText(MEI_MESSAGES.principalAdminOnly());
        return;
      }

      const targetPhoneOrJid = this.resolveAdminTargetPhone(msg, targetArg);
      if (!targetPhoneOrJid) {
        await msg.replyText(
          'Indica a quien quitarle admin: `.admin quitaradmin 5491122334455`, `.admin quitaradmin @usuario` o responde a su mensaje con `.admin quitaradmin`.',
        );
        return;
      }

      const result = this.auth.removeAdminNumber(targetPhoneOrJid);
      if (result.isPrincipal) {
        await msg.replyText('No puedes quitar al admin principal desde aqui.');
        return;
      }
      if (!result.digits) {
        await msg.replyText('Numero invalido. Usa codigo de pais sin `+`, por ejemplo `.admin quitaradmin 5491122334455`.');
        return;
      }
      if (!result.removed) {
        await msg.replyText(`*+${result.digits}* no estaba en la lista de admins.`);
        return;
      }
      await msg.replyText(`Listo, *+${result.digits}* ya no es admin.`);
      return;
    }

    await msg.replyText(await this.buildAdminPanel(msg));
  }

  private async handleFlexibleBanCommand(
    msg: IncomingBotMessage,
    rawArgs: string,
    defaultDurationMs?: number,
  ): Promise<void> {
    const trimmed = rawArgs.trim();
    let targetToken = '';
    let durationMs: number | null = defaultDurationMs ?? null;

    if (!defaultDurationMs) {
      const tokens = trimmed.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) {
        await msg.replyText(
          'Uso: `.ban @usuario <tiempo>` (ej: `.ban @usuario 15m`, `.ban Juan 2h`, `.ban 1 1d`, o responde un mensaje con `.ban 30m`).',
        );
        return;
      }

      const wholeDuration = parseFlexibleDurationMs(trimmed);
      if (wholeDuration !== null && msg.quotedSenderId && this.pickNonBotMentionJid(msg) === null) {
        durationMs = wholeDuration;
        targetToken = '';
      } else {
        if (tokens.length >= 3) {
          const lastTwo = `${tokens[tokens.length - 2]} ${tokens[tokens.length - 1]}`;
          const parsedTwo = parseFlexibleDurationMs(lastTwo);
          if (parsedTwo !== null) {
            durationMs = parsedTwo;
            targetToken = tokens.slice(0, -2).join(' ');
          }
        }
        if (durationMs === null && tokens.length >= 2) {
          const lastOne = tokens[tokens.length - 1]!;
          const parsedOne = parseFlexibleDurationMs(lastOne);
          if (parsedOne !== null) {
            durationMs = parsedOne;
            targetToken = tokens.slice(0, -1).join(' ');
          }
        }
        if (durationMs === null) {
          await msg.replyText(
            'Indica también el tiempo del ban (ej: `.ban @usuario 15m`, `.ban Juan 2h`, `.ban @usuario 1d`).',
          );
          return;
        }
      }
    } else {
      targetToken = trimmed;
    }

    const target = await this.resolveRegisteredUserTarget(msg, targetToken);
    if (!target) {
      await msg.replyText(
        'No pude identificar al usuario a banear. Menciónalo en el grupo con `@usuario`, responde a su mensaje o usa su username / nº de `.ls`.',
      );
      return;
    }

    const isPrincipal = this.auth.isPrincipalAdmin(
      msg.senderId,
      msg.isFromBotAccount,
      msg.senderAltId,
    );
    if (!isPrincipal && this.auth.isPrincipalTarget(target.userId)) {
      await msg.replyText('No puedes banear al admin principal.');
      return;
    }

    const finalDurationMs = durationMs ?? TEMP_BAN_DURATION_MS;
    this.gemini.banUserTemporarily(target.userId, finalDurationMs, msg.senderId);
    if (/^\d{7,15}$/.test(target.userId)) {
      this.gemini.endChat(`${target.userId}@s.whatsapp.net`);
    }
    await msg.replyText(
      `🚫 Listo, *${target.label}* (${formatUserIdLabel(target.userId)}) quedó baneado del bot por *${formatDurationCompact(finalDurationMs)}*.`,
    );
  }

  private async handleUnbanCommand(msg: IncomingBotMessage, targetArg: string): Promise<void> {
    const target = await this.resolveRegisteredUserTarget(msg, targetArg);
    if (!target) {
      await msg.replyText(
        'Indica a qué usuario desbanear: `.unban <@usuario | username | nº | teléfono>` (o responde a su mensaje).',
      );
      return;
    }

    const removed = this.gemini.unbanUser(target.userId);
    if (!removed) {
      await msg.replyText(`*${target.label}* no tenía baneo temporal activo.`);
      return;
    }
    await msg.replyText(
      `✅ Listo, quité el baneo de *${target.label}* (${formatUserIdLabel(target.userId)}).`,
    );
  }

  private async resolveRegisteredUserTarget(
    msg: IncomingBotMessage,
    targetArg: string,
  ): Promise<{ userId: string; label: string } | null> {
    const users = this.gemini.listRegisteredUsers();
    const trimmed = targetArg.trim();
    const cleanToken = trimmed.replace(/^@/, '').trim();

    if (/^\d{1,4}$/.test(cleanToken)) {
      const idx = Number.parseInt(cleanToken, 10) - 1;
      const found = users[idx];
      if (found) {
        return { userId: found.userId, label: found.username };
      }
    }

    const nonBotMention = this.pickNonBotMentionJid(msg);
    if (nonBotMention) {
      let canonical = normalizeCanonicalUserId(nonBotMention);
      if (msg.isGroup && msg.resolveGroupParticipantPhone) {
        const resolved = await msg.resolveGroupParticipantPhone(msg.chatId, nonBotMention);
        if (resolved) {
          canonical = resolved;
        }
      }
      const registered = this.gemini.getRegisteredUsername(canonical);
      return { userId: canonical, label: registered ?? formatUserIdLabel(canonical) };
    }

    if (cleanToken && !cleanToken.includes('@') && !/^\+?\d{7,15}$/.test(cleanToken)) {
      const byName = this.gemini.findUserByUsername(cleanToken);
      if (byName) {
        return { userId: byName.userId, label: byName.username };
      }
    }

    const digits = cleanToken.replace(/[^\d]/g, '');
    if (digits.length >= 7 && digits.length <= 15) {
      const registered = this.gemini.getRegisteredUsername(digits);
      return { userId: digits, label: registered ?? `+${digits}` };
    }

    if (!trimmed && msg.quotedSenderId) {
      let canonical = normalizeCanonicalUserId(msg.quotedSenderId);
      if (msg.isGroup && msg.resolveGroupParticipantPhone) {
        const resolved = await msg.resolveGroupParticipantPhone(msg.chatId, msg.quotedSenderId);
        if (resolved) {
          canonical = resolved;
        }
      }
      const registered = this.gemini.getRegisteredUsername(canonical);
      return { userId: canonical, label: registered ?? formatUserIdLabel(canonical) };
    }

    return null;
  }

  private buildUsersListPanel(): string {
    const users = this.gemini.listRegisteredUsers();
    const activeBans = new Map(
      this.gemini.listActiveUserBans().map((b) => [b.userId, b]),
    );
    const now = this.gemini.getNow();

    const lines: string[] = [];
    for (let i = 0; i < users.length; i += 1) {
      const u = users[i]!;
      const ban = activeBans.get(u.userId);
      const banTag = ban
        ? ` — 🚫 baneado (${Math.max(1, Math.ceil((ban.bannedUntil - now) / 60_000))} min)`
        : '';
      lines.push(`  *${i + 1}.* *${u.username}* (\`${formatUserIdLabel(u.userId)}\`)${banTag}`);
    }

    // Also surface any temp-banned users whose username was already deleted
    const registeredIds = new Set(users.map((u) => u.userId));
    const orphanBans = [...activeBans.values()].filter((b) => !registeredIds.has(b.userId));
    const orphanLines = orphanBans.map((b) => {
      const mins = Math.max(1, Math.ceil((b.bannedUntil - now) / 60_000));
      return `  • \`${formatUserIdLabel(b.userId)}\` — 🚫 baneado (${mins} min)`;
    });

    return [
      `👥 *Usuarios registrados (${users.length}):*`,
      lines.length > 0 ? lines.join('\n') : '  _(ninguno registrado todavia)_',
      ...(orphanLines.length > 0 ? ['', '🚫 *Otros baneos activos (30 min):*', ...orphanLines] : []),
      '',
      '📌 *Acciones sobre usuarios:*',
      '• `.admin borraruser <nº | username | teléfono>` — Borra el username y quita su permiso de IA.',
      '• `.ban <@usuario | username | nº | teléfono> <tiempo>` — Banea del bot por el tiempo que elijas (ej. `15m`, `2h`, `1d`).',
      '• `.unban <@usuario | username | nº | teléfono>` — Quita el baneo temporal antes de tiempo.',
    ].join('\n');
  }

  private resolveAdminTargetPhone(msg: IncomingBotMessage, targetArg: string): string | null {
    const botSet = new Set(msg.botMentionTokens);
    const nonBotMention = msg.mentionedJids.find((j) => {
      const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
      return !botSet.has(u);
    });
    if (nonBotMention) {
      return nonBotMention;
    }
    if (targetArg.trim()) {
      return targetArg.trim();
    }
    if (msg.quotedSenderId) {
      return msg.quotedSenderId;
    }
    return null;
  }

  private async handleGlobalAiToggle(msg: IncomingBotMessage, enabled: boolean): Promise<void> {
    this.gemini.setGlobalAiEnabled(enabled);
    this.logger.info({ enabled, admin: msg.senderId }, 'Global AI state toggled by admin');
    await msg.replyText(
      enabled ? MEI_MESSAGES.adminAiOnSuccess() : MEI_MESSAGES.adminAiOffSuccess(),
    );
  }

  private resolveRevokeTarget(msg: IncomingBotMessage, targetArg: string): string | null {
    const authorized = this.auth.listAuthorizedChats();

    // 1) Explicit numeric index from `.admin` list (1..N)
    if (/^\d{1,4}$/.test(targetArg)) {
      const idx = Number.parseInt(targetArg, 10) - 1;
      if (idx >= 0 && idx < authorized.length) {
        return authorized[idx]?.chatId ?? null;
      }
    }

    // 2) Mentioned contact (excluding bot itself)
    const botSet = new Set(msg.botMentionTokens);
    const nonBotMention = msg.mentionedJids.find((j) => {
      const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
      return !botSet.has(u);
    });
    if (nonBotMention) {
      return nonBotMention;
    }

    // 3) Full JID
    if (targetArg.includes('@')) {
      return targetArg.trim();
    }

    // 4) Direct phone number (8-15 digits)
    const digits = targetArg.replace(/[^\d]/g, '');
    if (digits.length >= 8 && digits.length <= 15) {
      return `${digits}@s.whatsapp.net`;
    }

    // 5) No argument: replied user -> block that contact; inside a group -> revoke & leave that group
    if (!targetArg) {
      if (msg.quotedSenderId) {
        return msg.quotedSenderId;
      }
      if (msg.isGroup) {
        return msg.chatId;
      }
    }

    return null;
  }

  private resolveUnblockTarget(msg: IncomingBotMessage, targetArg: string): string | null {
    const blocked = this.auth.listBlockedChats();

    // 1) Blocked index like B1, B2 or plain 1, 2
    const bMatch = /^b?(\d{1,4})$/i.exec(targetArg);
    if (bMatch) {
      const idx = Number.parseInt(bMatch[1] ?? '0', 10) - 1;
      if (idx >= 0 && idx < blocked.length) {
        return blocked[idx]?.chatId ?? null;
      }
    }

    // 2) Mentioned contact
    const botSet = new Set(msg.botMentionTokens);
    const nonBotMention = msg.mentionedJids.find((j) => {
      const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
      return !botSet.has(u);
    });
    if (nonBotMention) {
      return nonBotMention;
    }

    // 3) Full JID
    if (targetArg.includes('@')) {
      return targetArg.trim();
    }

    // 4) Phone number
    const digits = targetArg.replace(/[^\d]/g, '');
    if (digits.length >= 8 && digits.length <= 15) {
      return `${digits}@s.whatsapp.net`;
    }

    // 5) Replied contact
    if (!targetArg && msg.quotedSenderId) {
      return msg.quotedSenderId;
    }

    return null;
  }

  private async buildAdminPanel(msg: IncomingBotMessage): Promise<string> {
    const authorized = this.auth.listAuthorizedChats();
    const blocked = this.auth.listBlockedChats();
    const principalAdmins = this.auth.listPrincipalAdminNumbers();
    const secondaryAdmins = this.auth.listAdminNumbers();
    const registeredUsers = this.gemini.listRegisteredUsers();

    const authLines: string[] = [];
    for (let i = 0; i < authorized.length; i += 1) {
      const item = authorized[i]!;
      const groupName = item.chatId.endsWith('@g.us') ? await msg.getGroupName(item.chatId) : null;
      authLines.push(`  *${i + 1}.* ${formatChatLabel(item.chatId, groupName)}`);
    }

    const blockedLines: string[] = [];
    for (let i = 0; i < blocked.length; i += 1) {
      const item = blocked[i]!;
      const groupName = item.chatId.endsWith('@g.us') ? await msg.getGroupName(item.chatId) : null;
      blockedLines.push(`  *B${i + 1}.* ${formatChatLabel(item.chatId, groupName)}`);
    }

    return [
      '🛡️ *Panel Admin — Mei*',
      `🤖 *IA global:* ${this.gemini.isGlobalAiEnabled() ? 'Activa ✅' : 'Pausada ⏸️ (`.iaon` para reactivar)'}`,
      `⚡ *Cartas sin CD (test):* ${this.gacha?.isNoCdMode() ? 'Activado ✅ (`.nocd off` para desactivar)' : 'Desactivado ❌ (`.nocd on` para activar)'}`,
      `🧠 *Motor:* ${this.gemini.getActiveModelName()}`,
      '',
      '✅ *Chats con permiso activo:*',
      authLines.length > 0 ? authLines.join('\n') : '  _(ninguno activo)_',
      '',
      '🚫 *Bloqueados (sin permiso de `.start`):*',
      blockedLines.length > 0 ? blockedLines.join('\n') : '  _(ninguno bloqueado)_',
      '',
      `👑 *Admin principal:* ${principalAdmins.length > 0 ? principalAdmins.map((a) => `+${a}`).join(', ') : 'cuenta del bot'}`,
      `🛡️ *Admins:* ${secondaryAdmins.length > 0 ? secondaryAdmins.map((a) => `+${a}`).join(', ') : 'ninguno'}`,
      `👥 *Usuarios registrados:* ${registeredUsers.length}`,
      '',
      '📌 *Acciones:*',
      '• `.ls` (o `.admin ls`) — Lista usuarios registrados para borrar su user o banear.',
      '• `.admin borraruser <nº | username | teléfono>` — Borra un user registrado.',
      '• `.ban <@usuario | username | nº | tel> <tiempo>` — Banea a un usuario por el tiempo elegido (`15m`, `2h`, `1d`).',
      '• `.unban <@usuario | username | nº | tel>` — Quita un baneo temporal.',
      '• `.iaoff` / `.iaon` — Detiene o reactiva la IA en todos los chats y grupos.',
      '• `.nocd [on|off]` (o `.admin nocd`) — Activa/desactiva modo sin cooldown en cartas para testear.',
      '• `.admin quitar <nº | teléfono | @mención>` — Quita permisos y bloquea `.start` (si es grupo, Mei se sale sola).',
      '• `.admin permitir <B# | teléfono>` — Devuelve el permiso de usar `.start`.',
      '• `.admin add <teléfono | @mención>` — Da admin a otra persona *(solo admin principal)*.',
      '• `.admin quitaradmin <teléfono | @mención>` — Quita admin *(solo admin principal)*.',
    ].join('\n');
  }

  private async handleGachaNoCdToggle(msg: IncomingBotMessage, rawArg: string): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }

    const arg = rawArg.trim().toLowerCase();
    let nextState: boolean;
    if (['on', '1', 'true', 'si', 'sí', 'activar', 'enable'].includes(arg)) {
      nextState = true;
    } else if (['off', '0', 'false', 'no', 'desactivar', 'disable'].includes(arg)) {
      nextState = false;
    } else {
      nextState = !this.gacha.isNoCdMode();
    }

    this.gacha.setNoCdMode(nextState);
    await msg.replyText(
      nextState
        ? '⚡ *Modo Cartas Sin CD ACTIVADO* (pruebas): `.r` y `.c` sin enfriamiento hasta que mandes `.nocd off`.'
        : '⏱️ *Modo Cartas Sin CD DESACTIVADO*: volvieron los enfriamientos normales (3 `.r` cada 15 min, 1 `.c` cada 15 min).',
    );
  }

  private async dispatchCommand(
    msg: IncomingBotMessage,
    name: CommandName,
    args: string,
    skipAutomations = false,
  ): Promise<void> {
    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const runPostAutomations = async (): Promise<void> => {
      if (
        !skipAutomations &&
        this.automation &&
        name !== CommandName.Auto &&
        name !== CommandName.Stop &&
        name !== CommandName.User
      ) {
        await this.runMatchingCommandAutomations(msg, canonicalUserId, name);
      }
    };

    switch (name) {
      case CommandName.Help:
        await this.handleHelpCommand(msg);
        return;

      case CommandName.Stop:
        this.gemini.endChat(msg.chatId);
        this.auth.revokeChat(msg.chatId);
        await msg.replyText(MEI_MESSAGES.stoppedSuccess());
        return;

      case CommandName.Status:
        await msg.replyText(this.buildStatusMessage(msg.chatId));
        return;

      case CommandName.Sticker:
        await this.handlePlainStickerCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.StickerAudio:
        await this.handleSoundStickerCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Chat: {
        if (msg.isGroup) {
          await msg.replyText(MEI_MESSAGES.privateOnlyChatCommands());
          return;
        }
        if (!this.gemini.isGlobalAiEnabled()) {
          await msg.replyText(MEI_MESSAGES.aiDisabledGlobal());
          return;
        }

        if (!args) {
          this.gemini.activateChat(msg.chatId);
          await msg.replyText(MEI_MESSAGES.chatActivated());
          return;
        }
        await this.runGeminiTurn(msg, args);
        return;
      }

      case CommandName.NewChat:
        if (msg.isGroup) {
          await msg.replyText(MEI_MESSAGES.privateOnlyChatCommands());
          return;
        }
        this.gemini.startNewChat(msg.chatId);
        if (args) {
          if (!this.gemini.isGlobalAiEnabled()) {
            await msg.replyText(MEI_MESSAGES.aiDisabledGlobal());
            return;
          }
          await this.runGeminiTurn(msg, args);
          return;
        }
        await msg.replyText(MEI_MESSAGES.chatReset());
        return;

      case CommandName.EndChat:
        if (msg.isGroup) {
          await msg.replyText(MEI_MESSAGES.privateOnlyChatCommands());
          return;
        }
        this.gemini.endChat(msg.chatId);
        await msg.replyText(MEI_MESSAGES.chatEnded());
        return;

      case CommandName.TikTok:
        await this.handleVideoCommand(msg, args, VideoPlatform.TikTok);
        await runPostAutomations();
        return;

      case CommandName.Twitter:
        await this.handleVideoCommand(msg, args, VideoPlatform.Twitter);
        await runPostAutomations();
        return;

      case CommandName.YouTube:
        await this.handleVideoCommand(msg, args, VideoPlatform.YouTube);
        await runPostAutomations();
        return;

      case CommandName.Instagram:
        await this.handleVideoCommand(msg, args, VideoPlatform.Instagram);
        await runPostAutomations();
        return;

      case CommandName.User: {
        const current = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId);
        if (!args.trim()) {
          if (current) {
            await msg.replyText(
              `Tu username registrado (ligado a tu numero) es *${current}*. Para cambiarlo manda \`.user <nuevo_username>\` (una sola palabra, sin espacios).`,
            );
          } else {
            await msg.replyText(MEI_MESSAGES.registrationRequired());
          }
          return;
        }

        const outcome = this.gemini.registerUniqueUsername(msg.senderId, args, msg.senderAltId);
        if (outcome.status === 'invalid') {
          await msg.replyText(
            outcome.reason === 'spaces'
              ? MEI_MESSAGES.usernameNoSpaces()
              : MEI_MESSAGES.usernameInvalid(),
          );
          return;
        }
        if (outcome.status === 'taken') {
          await msg.replyText(MEI_MESSAGES.usernameTaken(args.trim()));
          return;
        }
        await msg.replyText(
          outcome.isNew
            ? MEI_MESSAGES.usernameRegisteredFirstTime(outcome.username)
            : MEI_MESSAGES.usernameUpdated(outcome.username),
        );
        return;
      }

      case CommandName.Roll:
        await this.handleGachaRollCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Claim:
        await this.handleGachaClaimCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.ClaimPay:
        await this.handleGachaClaimPayCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Daily:
        await this.handleGachaDailyCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Cooldown:
        await this.handleGachaCooldownCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.SearchAnime:
        await this.handleGachaSearchSeriesCommand(msg, args, 'ANIME');
        await runPostAutomations();
        return;

      case CommandName.SearchManga:
        await this.handleGachaSearchSeriesCommand(msg, args, 'MANGA');
        await runPostAutomations();
        return;

      case CommandName.SearchGame:
        await this.handleGachaSearchSeriesCommand(msg, args, 'GAME');
        await runPostAutomations();
        return;

      case CommandName.Inventory:
        await this.handleGachaInventoryCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.Card:
        await this.handleGachaCardCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.Sell:
        await this.handleGachaSellCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.BuyCard:
        await this.handleGachaBuyCardCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Trade:
        await this.handleGachaTradeCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.AcceptTrade:
        await this.handleGachaAcceptTradeCommand(msg);
        await runPostAutomations();
        return;

      case CommandName.Remind:
        await this.handleRemindCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.Reminders:
        await this.handleRemindersCommand(msg, args);
        await runPostAutomations();
        return;

      case CommandName.Auto:
        await this.handleAutoCommand(msg, args);
        return;

      case CommandName.Start:
      case CommandName.Admin:
      case CommandName.Ls:
      case CommandName.IaOff:
      case CommandName.IaOn:
      case CommandName.NoCd:
      case CommandName.Ban:
      case CommandName.Unban:
      case CommandName.Kick:
      case CommandName.Add:
      case CommandName.Rules:
        return;
    }
  }

  private async handleHelpCommand(msg: IncomingBotMessage): Promise<void> {
    const caption = MEI_MESSAGES.help();
    const profilePic =
      (await msg.getProfilePicture('bot')) ?? (await msg.getProfilePicture('sender'));
    if (profilePic && profilePic.length > 0) {
      await msg.replyImage(profilePic, caption);
      return;
    }
    await msg.replyText(caption);
  }

  private async handlePlainStickerCommand(msg: IncomingBotMessage): Promise<void> {
    this.heavyLimiter.consume(`media:${msg.senderId}`);

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const recent = this.getRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`);
    const useDirect = msg.directMediaKind === 'image' || msg.directMediaKind === 'video';
    const useQuoted = !useDirect && (msg.quotedMediaKind === 'image' || msg.quotedMediaKind === 'video');
    const useRecent = !useDirect && !useQuoted && Boolean(recent && (recent.kind === 'image' || recent.kind === 'video'));

    if (!useDirect && !useQuoted && !useRecent) {
      await msg.replyText(
        '🎨 Mándame o responde a una *foto, GIF o video* (o pídemelo mencionándome) y te hago el sticker 1:1 ✨',
      );
      return;
    }

    await msg.sendTyping(true);
    try {
      const mediaBuf = useDirect
        ? await msg.downloadDirectMedia()
        : useQuoted
          ? await msg.downloadQuotedMedia()
          : await recent!.download();
      if (!mediaBuf || mediaBuf.length === 0) {
        await msg.replyText('⚠️ No pude descargar el archivo. ¿Me lo pasas otra vez?');
        return;
      }

      const result = await this.stickers.createSticker(mediaBuf, false);
      await msg.replySticker(result.sticker, { isAnimated: result.animated });
    } finally {
      await msg.sendTyping(false);
    }
  }

  private async handleSoundStickerCommand(msg: IncomingBotMessage): Promise<void> {
    this.heavyLimiter.consume(`media:${msg.senderId}`);

    const direct = msg.directMediaKind;
    const quoted = msg.quotedMediaKind;

    if (direct === 'none' && quoted === 'none') {
      await msg.replyText(
        [
          '🔊 *Para hacer un sticker con sonido (`.sa`, máx. 30 s):*',
          '• Responde `.sa` a un *video con audio*.',
          '• O responde con una *foto* (pie `.sa`) a una *nota de voz/audio*.',
          '• O en 2 pasos: manda `.sa` a una imagen/sticker y luego `.sa` a un audio.',
        ].join('\n'),
      );
      return;
    }

    await msg.sendTyping(true);
    try {
      const directIsVisual = direct === 'image' || direct === 'video';
      const quotedIsVisual = quoted === 'image' || quoted === 'video';

      if (directIsVisual && quoted === 'audio') {
        const [visualBuf, audioBuf] = await Promise.all([
          msg.downloadDirectMedia(),
          msg.downloadQuotedMedia(),
        ]);
        if (!visualBuf || !audioBuf) {
          await msg.replyText('⚠️ No pude descargar la imagen o el audio. ¿Me los pasas otra vez?');
          return;
        }
        const result = await this.stickers.createSoundStickerFromPair(visualBuf, audioBuf);
        await msg.replySticker(result.sticker, {
          isAnimated: result.animated,
          sound: result.audioSound ?? undefined,
          soundDurationSeconds: result.audioDurationSeconds ?? undefined,
        });
        return;
      }

      if (direct === 'audio' && quotedIsVisual) {
        const [audioBuf, visualBuf] = await Promise.all([
          msg.downloadDirectMedia(),
          msg.downloadQuotedMedia(),
        ]);
        if (!visualBuf || !audioBuf) {
          await msg.replyText('⚠️ No pude descargar la imagen o el audio. ¿Me los pasas otra vez?');
          return;
        }
        const result = await this.stickers.createSoundStickerFromPair(visualBuf, audioBuf);
        await msg.replySticker(result.sticker, {
          isAnimated: result.animated,
          sound: result.audioSound ?? undefined,
          soundDurationSeconds: result.audioDurationSeconds ?? undefined,
        });
        return;
      }

      const activeKind = direct !== 'none' ? direct : quoted;
      const activeBuf =
        direct !== 'none' ? await msg.downloadDirectMedia() : await msg.downloadQuotedMedia();

      if (!activeBuf || activeBuf.length === 0) {
        await msg.replyText('⚠️ No pude descargar el archivo. ¿Me lo pasas otra vez?');
        return;
      }

      if (activeKind === 'video') {
        const result = await this.stickers.createSticker(activeBuf, true);
        if (result.audioSound) {
          await msg.replySticker(result.sticker, {
            isAnimated: result.animated,
            sound: result.audioSound,
            soundDurationSeconds: result.audioDurationSeconds ?? undefined,
          });
          return;
        }
        const stageKey = `${msg.chatId}:${msg.senderId}`;
        const existing = this.takePendingSoundPart(stageKey, 'audio');
        if (existing) {
          const paired = await this.stickers.createSoundStickerFromPair(activeBuf, existing.buffer);
          await msg.replySticker(paired.sticker, {
            isAnimated: paired.animated,
            sound: paired.audioSound ?? undefined,
            soundDurationSeconds: paired.audioDurationSeconds ?? undefined,
          });
          return;
        }
        await msg.replySticker(result.sticker, { isAnimated: result.animated });
        await msg.replyText(
          'Ese video no tenía audio, así que te hice el sticker normal ✨ Si quieres ponerle sonido, responde `.sa` a una nota de voz y luego `.sa` a este sticker.',
        );
        return;
      }

      const stageKey = `${msg.chatId}:${msg.senderId}`;

      if (activeKind === 'image') {
        const pendingAudio = this.takePendingSoundPart(stageKey, 'audio');
        if (pendingAudio) {
          const result = await this.stickers.createSoundStickerFromPair(activeBuf, pendingAudio.buffer);
          await msg.replySticker(result.sticker, {
            isAnimated: result.animated,
            sound: result.audioSound ?? undefined,
            soundDurationSeconds: result.audioDurationSeconds ?? undefined,
          });
          return;
        }
        this.savePendingSoundPart(stageKey, 'visual', activeBuf);
        await msg.replyText(
          '🎨 ¡Listo, guardé la imagen! Ahora responde a un *audio o nota de voz* (máx. 30 s) con `.sa` 🔊✨',
        );
        return;
      }

      if (activeKind === 'audio') {
        const pendingVisual = this.takePendingSoundPart(stageKey, 'visual');
        if (pendingVisual) {
          const result = await this.stickers.createSoundStickerFromPair(pendingVisual.buffer, activeBuf);
          await msg.replySticker(result.sticker, {
            isAnimated: result.animated,
            sound: result.audioSound ?? undefined,
            soundDurationSeconds: result.audioDurationSeconds ?? undefined,
          });
          return;
        }
        this.savePendingSoundPart(stageKey, 'audio', activeBuf);
        await msg.replyText(
          '🔊 ¡Audio guardado! Ahora mándame o responde a una *imagen, sticker o video* con `.sa` 🎨✨',
        );
      }
    } finally {
      await msg.sendTyping(false);
    }
  }

  private savePendingSoundPart(key: string, kind: 'visual' | 'audio', buffer: Buffer): void {
    const now = Date.now();
    this.prunePendingSoundParts(now);
    this.pendingSoundParts.set(key, {
      kind,
      buffer,
      expiresAt: now + PENDING_SOUND_PART_TTL_MS,
    });
  }

  private takePendingSoundPart(
    key: string,
    expectedKind: 'visual' | 'audio',
  ): PendingSoundStickerPart | null {
    const now = Date.now();
    const entry = this.pendingSoundParts.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.pendingSoundParts.delete(key);
      return null;
    }
    if (entry.kind !== expectedKind) {
      return null;
    }
    this.pendingSoundParts.delete(key);
    return entry;
  }

  private saveRecentSenderMedia(
    key: string,
    kind: IncomingMediaSlot,
    download: () => Promise<Buffer | null>,
  ): void {
    const now = Date.now();
    for (const [k, v] of this.recentMediaBySender) {
      if (v.expiresAt <= now) this.recentMediaBySender.delete(k);
    }
    this.recentMediaBySender.set(key, {
      kind,
      download,
      expiresAt: now + PENDING_SOUND_PART_TTL_MS,
    });
    if (this.recentMediaBySender.size > 60) {
      const first = this.recentMediaBySender.keys().next().value;
      if (first) this.recentMediaBySender.delete(first);
    }
  }

  private getRecentSenderMedia(key: string): RecentSenderMediaRef | null {
    const entry = this.recentMediaBySender.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.recentMediaBySender.delete(key);
      return null;
    }
    return entry;
  }

  private prunePendingSoundParts(now: number): void {
    for (const [k, v] of this.pendingSoundParts) {
      if (v.expiresAt <= now) {
        this.pendingSoundParts.delete(k);
      }
    }
    if (this.pendingSoundParts.size > 50) {
      const oldestKey = this.pendingSoundParts.keys().next().value;
      if (oldestKey) {
        this.pendingSoundParts.delete(oldestKey);
      }
    }
  }

  private async handleVideoCommand(
    msg: IncomingBotMessage,
    rawArgs: string,
    platform: VideoPlatform,
  ): Promise<void> {
    this.heavyLimiter.consume(`media:${msg.senderId}`);

    const cmd =
      platform === VideoPlatform.TikTok
        ? '.tk'
        : platform === VideoPlatform.Twitter
          ? '.x'
          : platform === VideoPlatform.YouTube
            ? '.yt'
            : '.ig';
    const label =
      platform === VideoPlatform.TikTok
        ? 'TikTok'
        : platform === VideoPlatform.Twitter
          ? 'X / Twitter'
          : platform === VideoPlatform.YouTube
            ? 'YouTube'
            : 'Instagram';

    const urlToken = extractUrlFromArgs(rawArgs);
    if (!urlToken) {
      await msg.replyText(`🎬 Pásame un link de ${label}. Ejemplo:\n\`${cmd} https://...\``);
      return;
    }

    await msg.sendTyping(true);
    try {
      const video = await this.videos.download(urlToken, platform);
      const shortLabel =
        platform === VideoPlatform.TikTok
          ? 'TikTok'
          : platform === VideoPlatform.Twitter
            ? 'X'
            : platform === VideoPlatform.YouTube
              ? 'YouTube'
              : 'Instagram';
      const sizeMb = (video.sizeBytes / (1024 * 1024)).toFixed(1);
      await msg.replyVideo(video.buffer, `✨ ¡Aquí tienes tu video de ${shortLabel}! (${sizeMb} MB)`);
    } finally {
      await msg.sendTyping(false);
    }
  }

  private buildMeiLiveBotContext(
    msg: IncomingBotMessage,
    prompt: string,
    isAdminSpeaker: boolean,
  ): string | undefined {
    const parts: string[] = [];
    const canonicalSpeaker = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const speakerName =
      this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    if (isAdminSpeaker) {
      const activeBans = this.gemini.listActiveUserBans();
      const now = this.gemini.getNow();
      const banList =
        activeBans.length > 0
          ? activeBans
              .map((b) => {
                const uname = this.gemini.getRegisteredUsername(b.userId) ?? formatUserIdLabel(b.userId);
                const left = formatDurationCompact(Math.max(1000, b.bannedUntil - now));
                return `${uname} (${left})`;
              })
              .join(', ')
          : 'ninguno';
      const registeredNames = this.gemini
        .listRegisteredUsers()
        .slice(0, 20)
        .map((u) => u.username)
        .join(', ');

      parts.push(
        `[Permisos: Quien te habla (${speakerName}) ES tu admin autorizado. OBEDECE Y EJECUTA SIEMPRE sus ordenes con [[ACTION:ADMIN_...]] sin negarte ni pedir motivos.]`,
        `[Baneados activos: ${banList}. Usuarios registrados: ${registeredNames || 'ninguno'}.]`,
      );
    }

    const recentMedia = this.getRecentSenderMedia(`${msg.chatId}:${canonicalSpeaker}`);
    if (msg.directMediaKind !== 'none' || msg.quotedMediaKind !== 'none' || recentMedia) {
      const mediaKind =
        msg.directMediaKind !== 'none'
          ? msg.directMediaKind
          : msg.quotedMediaKind !== 'none'
            ? msg.quotedMediaKind
            : recentMedia!.kind;
      parts.push(
        `[Media disponible de ${speakerName}: ${mediaKind}. Puedes crearle sticker con [[ACTION:STICKER]] o [[ACTION:STICKER_AUDIO]] si te lo pide.]`,
      );
    }

    const urlInContext = extractUrlFromArgs(prompt) ?? (msg.quotedText ? extractUrlFromArgs(msg.quotedText) : null);
    if (urlInContext && this.detectVideoPlatformFromUrl(urlInContext)) {
      parts.push(
        `[Link de video detectado: ${urlInContext}. Si pide bajarlo usa [[ACTION:DOWNLOAD_VIDEO:${urlInContext}]].]`,
      );
    }

    if (msg.isGroup && this.gacha) {
      const pendingTrade = this.gacha.getPendingTradeFor(msg.chatId, MEI_BOT_PLAYER_ID);
      const pendingSale = this.gacha.getPendingSaleFor(msg.chatId, MEI_BOT_PLAYER_ID);
      const userPendingTrade = this.gacha.getPendingTradeFor(msg.chatId, canonicalSpeaker);
      const userPendingSale = this.gacha.getPendingSaleFor(msg.chatId, canonicalSpeaker);
      const includeCardContext =
        isCardOrBotTopic(prompt) ||
        Boolean(pendingTrade) ||
        Boolean(pendingSale) ||
        Boolean(userPendingTrade) ||
        Boolean(userPendingSale);

      if (includeCardContext) {
        const userCd = this.gacha.getCooldownStatus(msg.chatId, canonicalSpeaker);
        const userInv = this.gacha.getInventory(msg.chatId, canonicalSpeaker);
        const userAutos = this.automation
          ? this.automation.listUserAutomations({ chatId: msg.chatId, ownerUserId: canonicalSpeaker })
          : [];
        const activeDrops = this.gacha.listActiveDropsInChat(msg.chatId, canonicalSpeaker);

        parts.push(
          `[Estado de ${speakerName} en este grupo]`,
          `Tiradas de ${speakerName}: ${userCd.noCdMode ? 'ilimitadas (nocd)' : `${userCd.rollsLeft}/${userCd.maxRolls}${userCd.rollsLeft < userCd.maxRolls ? ` (recarga en ${formatDurationCompact(userCd.rollResetInMs)})` : ' (listas)'}`}. Reclamo gratis (.c): ${userCd.claimReady ? 'listo' : `faltan ${formatDurationCompact(userCd.claimRetryAfterMs)}`}. Monedas: ${userInv.coins}. Cartas: ${userInv.totalCards}${userInv.items.length > 0 ? ` (${userInv.items.slice(0, 8).map((i) => `#${i.slot} ${i.card.name} [${i.card.rarity}]`).join(', ')})` : ''}.`,
        );

        if (userAutos.length > 0) {
          parts.push(
            `Automatizaciones activas de ${speakerName}: ${userAutos.map((a) => `#${a.id} ${a.triggerType}`).join(', ')}.`,
          );
        }
        if (userPendingTrade) {
          const prop = this.gemini.getRegisteredUsername(userPendingTrade.proposerPhone) ?? 'Alguien';
          parts.push(
            `Trade pendiente para ${speakerName}: ${prop} le ofrece ${userPendingTrade.proposerCard.name} por su ${userPendingTrade.targetCard.name} (puede aceptar con [[ACTION:USER_ACCEPT]]).`,
          );
        }
        if (userPendingSale) {
          const sel = this.gemini.getRegisteredUsername(userPendingSale.sellerPhone) ?? 'Alguien';
          parts.push(
            `Venta pendiente para ${speakerName}: ${sel} le vende ${userPendingSale.card.name} en ${userPendingSale.price} monedas (puede comprar con [[ACTION:USER_ACCEPT]]).`,
          );
        }

        if (activeDrops.length > 0) {
          const dropSummary = activeDrops
            .slice(0, 5)
            .map(
              (d, idx) =>
                `#${idx + 1} ${d.card.name} (${d.card.rarity}, ${d.isProtectedForClaimer ? 'protegida' : 'reclamable'})`,
            )
            .join(', ');
          parts.push(`Cartas activas en mesa ahora: ${dropSummary}.`);
        }

        const cd = this.gacha.getCooldownStatus(msg.chatId, MEI_BOT_PLAYER_ID);
        const inv = this.gacha.getInventory(msg.chatId, MEI_BOT_PLAYER_ID);
        parts.push(
          `[Estado propio de Mei: Tus tiradas (.r): ${cd.noCdMode ? 'ilimitadas (modo nocd)' : `${cd.rollsLeft}/${cd.maxRolls}`}, reclamo (.c) ${cd.claimReady ? 'listo' : formatDurationCompact(cd.claimRetryAfterMs)}, ${inv.totalCards} cartas, ${inv.coins} monedas. Si te piden ver tu inventario SIEMPRE pon [[ACTION:INVENTORY]]. Si aceptas hacer un tradeo propio pon [[ACTION:MEI_TRADE:Usuario|TuCarta|SuCarta]].]`,
        );

        if (pendingTrade) {
          const proposer = this.gemini.getRegisteredUsername(pendingTrade.proposerPhone) ?? 'Alguien';
          parts.push(
            `Oferta de intercambio pendiente PARA MEI: ${proposer} ofrece ${pendingTrade.proposerCard.name} (${pendingTrade.proposerCard.rarity}) por tu ${pendingTrade.targetCard.name} (${pendingTrade.targetCard.rarity}).`,
          );
        }
        if (pendingSale) {
          const seller = this.gemini.getRegisteredUsername(pendingSale.sellerPhone) ?? 'Alguien';
          parts.push(
            `Oferta de venta pendiente PARA MEI: ${seller} te vende ${pendingSale.card.name} (${pendingSale.card.rarity}) por ${pendingSale.price} monedas.`,
          );
        }
      }
    }

    return parts.length > 0 ? parts.join('\n') : undefined;
  }

  private async runGeminiTurn(msg: IncomingBotMessage, prompt: string): Promise<void> {
    if (!this.gemini.isGlobalAiEnabled()) {
      return;
    }
    await msg.sendTyping(true);
    try {
      const canonicalSpeaker = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
      const isAdminSpeaker = this.auth.isAdmin(
        msg.senderId,
        msg.isFromBotAccount,
        msg.senderAltId,
      );
      const liveContext = this.buildMeiLiveBotContext(msg, prompt, isAdminSpeaker);
      const rawReply = await this.gemini.sendMessage(
        msg.chatId,
        prompt,
        {
          userId: msg.senderId,
          senderAltId: msg.senderAltId,
          pushName: msg.senderPushName,
          isGroup: msg.isGroup,
        },
        liveContext,
      );

      const parsed = parseMeiAiActions(rawReply);
      const hasMedia =
        msg.directMediaKind !== 'none' ||
        msg.quotedMediaKind !== 'none' ||
        Boolean(this.getRecentSenderMedia(`${msg.chatId}:${canonicalSpeaker}`));
      const candidateUrl =
        extractUrlFromArgs(prompt) ?? (msg.quotedText ? extractUrlFromArgs(msg.quotedText) : null);
      const supportedUrl =
        candidateUrl && this.detectVideoPlatformFromUrl(candidateUrl) ? candidateUrl : null;

      const actionsToRun =
        parsed.actions.length > 0
          ? parsed.actions
          : inferFallbackActionsFromPrompt({
              prompt,
              hasMedia,
              extractedUrl: supportedUrl,
            });

      if (parsed.text) {
        await msg.replyText(parsed.text);
      }
      for (const action of actionsToRun) {
        try {
          await this.executeMeiAiAction(msg, action, isAdminSpeaker);
        } catch (actionErr) {
          if (actionErr instanceof AppError) {
            await msg.replyText(actionErr.userMessage);
          } else {
            this.logger.warn(
              {
                chatId: msg.chatId,
                action: action.type,
                err: actionErr instanceof Error ? actionErr.message : 'unknown',
              },
              'Non-fatal error executing Mei AI action',
            );
            await msg.replyText(
              '⚠️ No pude completar esa acción ahora mismo, intenta de nuevo o usa el comando directo.',
            );
          }
        }
      }
    } finally {
      await msg.sendTyping(false);
    }
  }

  private async executeMeiAiAction(
    msg: IncomingBotMessage,
    action: MeiAiAction,
    isAdminSpeaker: boolean,
  ): Promise<void> {
    if (isAdminAiAction(action)) {
      if (!isAdminSpeaker) {
        this.logger.warn(
          { chatId: msg.chatId, sender: msg.senderId, action: action.type },
          'Blocked unauthorized admin AI action requested by non-admin',
        );
        return;
      }

      switch (action.type) {
        case 'admin_ban':
          await msg.sendMessageToChat(msg.chatId, `.ban ${action.target} ${action.duration}`);
          await this.handleFlexibleBanCommand(msg, `${action.target} ${action.duration}`);
          return;
        case 'admin_unban':
          await msg.sendMessageToChat(msg.chatId, `.unban ${action.target}`);
          await this.handleUnbanCommand(msg, action.target);
          return;
        case 'admin_kick':
          await msg.sendMessageToChat(msg.chatId, `.kick ${action.target}`);
          await this.handleKickCommand(msg, action.target);
          return;
        case 'admin_add':
          await msg.sendMessageToChat(msg.chatId, `.add ${action.target}`);
          await this.handleAddCommand(msg, action.target);
          return;
        case 'admin_rule_cmd': {
          const targetSuffix = action.target && action.target !== '*' ? ` ${action.target}` : '';
          const actStr = action.action === 'kick' ? 'kick' : `ban ${action.duration}`;
          const ruleArgs = `limite ${action.command} ${action.count} ${action.window} ${actStr}${targetSuffix}`;
          await msg.sendMessageToChat(msg.chatId, `.regla ${ruleArgs}`);
          await this.handleRulesCommand(msg, ruleArgs);
          return;
        }
        case 'admin_rule_insult': {
          const targetSuffix = action.target && action.target !== '*' ? ` ${action.target}` : '';
          const actStr = action.action === 'kick' ? 'kick' : `ban ${action.duration}`;
          const ruleArgs = `insultos ${actStr}${targetSuffix}`;
          await msg.sendMessageToChat(msg.chatId, `.regla ${ruleArgs}`);
          await this.handleRulesCommand(msg, ruleArgs);
          return;
        }
        case 'admin_rule_keyword': {
          const actStr = action.action === 'kick' ? 'kick' : `ban ${action.duration}`;
          const ruleArgs = `palabra "${action.keyword}" ${actStr}`;
          await msg.sendMessageToChat(msg.chatId, `.regla ${ruleArgs}`);
          await this.handleRulesCommand(msg, ruleArgs);
          return;
        }
        case 'admin_list_rules':
          await msg.sendMessageToChat(msg.chatId, '.reglas');
          await this.handleRulesCommand(msg, '');
          return;
        case 'admin_del_rule':
          await msg.sendMessageToChat(msg.chatId, `.regla borrar ${action.id}`);
          await this.handleRulesCommand(msg, `borrar ${action.id}`);
          return;
        case 'admin_deluser':
          await msg.sendMessageToChat(msg.chatId, `.admin borraruser ${action.target}`);
          await this.handleAdminCommand(msg, `borraruser ${action.target}`);
          return;
        case 'admin_nocd':
          await msg.sendMessageToChat(msg.chatId, `.nocd ${action.enabled ? 'on' : 'off'}`);
          await this.handleGachaNoCdToggle(msg, action.enabled ? 'on' : 'off');
          return;
        case 'admin_ls':
          await msg.sendMessageToChat(msg.chatId, '.ls');
          await msg.replyText(this.buildUsersListPanel());
          return;
        case 'admin_iaoff':
          await msg.sendMessageToChat(msg.chatId, '.iaoff');
          await this.handleGlobalAiToggle(msg, false);
          return;
        case 'admin_iaon':
          await msg.sendMessageToChat(msg.chatId, '.iaon');
          await this.handleGlobalAiToggle(msg, true);
          return;
        case 'admin_revoke_chat':
          await msg.sendMessageToChat(msg.chatId, '.admin quitar');
          await this.handleAdminCommand(msg, 'quitar');
          return;
        case 'admin_add_admin':
          await msg.sendMessageToChat(msg.chatId, `.admin addadmin ${action.target}`);
          await this.handleAdminCommand(msg, `addadmin ${action.target}`);
          return;
        case 'admin_del_admin':
          await msg.sendMessageToChat(msg.chatId, `.admin quitaradmin ${action.target}`);
          await this.handleAdminCommand(msg, `quitaradmin ${action.target}`);
          return;
        case 'admin_unblock':
          await msg.sendMessageToChat(msg.chatId, `.admin permitir ${action.target}`);
          await this.handleAdminCommand(msg, `permitir ${action.target}`);
          return;
      }
    }

    if (action.type === 'help') {
      await msg.sendMessageToChat(msg.chatId, '.help');
      await this.handleHelpCommand(msg);
      return;
    }
    if (action.type === 'status') {
      await msg.sendMessageToChat(msg.chatId, '.status');
      await msg.replyText(this.buildStatusMessage(msg.chatId));
      return;
    }
    if (action.type === 'remind_cd') {
      const arg = action.scope === 'roll' ? 'r' : action.scope === 'claim' ? 'c' : 'cd';
      await msg.sendMessageToChat(msg.chatId, `.recordar ${arg}`);
      await this.handleRemindCommand(msg, arg);
      return;
    }
    if (action.type === 'remind_custom') {
      const arg = `${action.duration} ${action.message}`;
      await msg.sendMessageToChat(msg.chatId, `.recordar ${arg}`);
      await this.handleRemindCommand(msg, arg);
      return;
    }
    if (action.type === 'list_reminders') {
      await msg.sendMessageToChat(msg.chatId, '.recordatorios');
      await this.handleRemindersCommand(msg, '');
      return;
    }
    if (action.type === 'del_reminder') {
      await msg.sendMessageToChat(msg.chatId, `.recordatorios borrar ${action.id}`);
      await this.handleRemindersCommand(msg, `borrar ${action.id}`);
      return;
    }
    if (action.type === 'sticker') {
      await msg.sendMessageToChat(msg.chatId, '.s');
      await this.dispatchCommand(msg, CommandName.Sticker, '');
      return;
    }
    if (action.type === 'sticker_audio') {
      await msg.sendMessageToChat(msg.chatId, '.sa');
      await this.dispatchCommand(msg, CommandName.StickerAudio, '');
      return;
    }
    if (action.type === 'download_video') {
      const resolvedUrl =
        action.url !== 'auto' && action.url.startsWith('http')
          ? action.url
          : (extractUrlFromArgs(msg.text) ?? (msg.quotedText ? extractUrlFromArgs(msg.quotedText) : null) ?? '');
      const platform = resolvedUrl ? this.detectVideoPlatformFromUrl(resolvedUrl) : null;
      if (!platform || !resolvedUrl) {
        await msg.replyText('Pásame o responde a un link válido de TikTok, X/Twitter, YouTube o Instagram.');
        return;
      }
      const cmdName =
        platform === VideoPlatform.TikTok
          ? CommandName.TikTok
          : platform === VideoPlatform.Twitter
            ? CommandName.Twitter
            : platform === VideoPlatform.YouTube
              ? CommandName.YouTube
              : CommandName.Instagram;
      await msg.sendMessageToChat(msg.chatId, `.${cmdName} ${resolvedUrl}`);
      await this.dispatchCommand(msg, cmdName, resolvedUrl);
      return;
    }
    if (action.type === 'user_roll') {
      await msg.sendMessageToChat(msg.chatId, '.r');
      await this.dispatchCommand(msg, CommandName.Roll, '');
      return;
    }
    if (action.type === 'user_claim' || action.type === 'user_cpay') {
      const resolvedDropId = this.resolveActiveDropMessageIdForUser(msg, action.target);
      if (!resolvedDropId) {
        await msg.replyText('🃏 No encontré ninguna carta activa disponible en la mesa para reclamar ahora mismo.');
        return;
      }
      const cmdText = action.type === 'user_cpay' ? '.cpay' : '.c';
      await msg.sendMessageToChat(msg.chatId, cmdText, resolvedDropId);
      const syntheticMsg: IncomingBotMessage = { ...msg, quotedMessageId: resolvedDropId };
      await this.dispatchCommand(
        syntheticMsg,
        action.type === 'user_cpay' ? CommandName.ClaimPay : CommandName.Claim,
        '',
      );
      return;
    }
    if (action.type === 'user_daily') {
      await msg.sendMessageToChat(msg.chatId, '.daily');
      await this.dispatchCommand(msg, CommandName.Daily, '');
      return;
    }
    if (action.type === 'user_cd') {
      await msg.sendMessageToChat(msg.chatId, '.cd');
      await this.dispatchCommand(msg, CommandName.Cooldown, '');
      return;
    }
    if (action.type === 'user_inv') {
      await msg.sendMessageToChat(msg.chatId, action.rarity ? `.inv ${action.rarity}` : '.inv');
      await this.dispatchCommand(msg, CommandName.Inventory, action.rarity ?? '');
      return;
    }
    if (action.type === 'user_card') {
      const slot = this.resolveUserCardSlot(msg.chatId, msg.senderId, msg.senderAltId, action.target);
      if (!slot) {
        await msg.replyText(`No encontré la carta *"${action.target}"* en tu inventario de este grupo.`);
        return;
      }
      await msg.sendMessageToChat(msg.chatId, `.card ${slot}`);
      await this.dispatchCommand(msg, CommandName.Card, String(slot));
      return;
    }
    if (action.type === 'user_sell') {
      const slot = this.resolveUserCardSlot(msg.chatId, msg.senderId, msg.senderAltId, action.target);
      if (!slot) {
        await msg.replyText(`No encontré la carta *"${action.target}"* en tu inventario de este grupo.`);
        return;
      }
      await msg.sendMessageToChat(msg.chatId, `.vender ${slot}`);
      await this.dispatchCommand(msg, CommandName.Sell, String(slot));
      return;
    }
    if (action.type === 'user_sell_p2p') {
      const slot = this.resolveUserCardSlot(msg.chatId, msg.senderId, msg.senderAltId, action.cardTarget);
      if (!slot) {
        await msg.replyText(`No encontré la carta *"${action.cardTarget}"* en tu inventario.`);
        return;
      }
      const buyerTarget = await this.resolveTradeTargetPhone(msg, action.buyer);
      if (!buyerTarget) {
        await msg.replyText(`No encontré al usuario *"${action.buyer}"* registrado.`);
        return;
      }
      const buyerArg = buyerTarget === MEI_BOT_PLAYER_ID ? 'Mei' : buyerTarget;
      await msg.sendMessageToChat(msg.chatId, `.vender ${slot} ${action.buyer} ${action.price}`);
      await this.dispatchCommand(msg, CommandName.Sell, `${slot} ${buyerArg} ${action.price}`);
      return;
    }
    if (action.type === 'user_trade') {
      const mySlot = this.resolveUserCardSlot(msg.chatId, msg.senderId, msg.senderAltId, action.myCard);
      if (!mySlot) {
        await msg.replyText(`No encontré *"${action.myCard}"* en tu inventario.`);
        return;
      }
      const partnerTarget = await this.resolveTradeTargetPhone(msg, action.partner);
      if (!partnerTarget) {
        await msg.replyText(`No encontré al usuario *"${action.partner}"* registrado.`);
        return;
      }
      const theirSlot = this.resolveUserCardSlot(msg.chatId, partnerTarget, undefined, action.theirCard);
      if (!theirSlot) {
        await msg.replyText(`No encontré *"${action.theirCard}"* en el inventario de *${action.partner}*.`);
        return;
      }
      const partnerArg = partnerTarget === MEI_BOT_PLAYER_ID ? 'Mei' : partnerTarget;
      await msg.sendMessageToChat(msg.chatId, `.trade ${action.partner} ${mySlot} ${theirSlot}`);
      await this.dispatchCommand(msg, CommandName.Trade, `${partnerArg} ${mySlot} ${theirSlot}`);
      return;
    }
    if (action.type === 'user_accept') {
      const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
      if (this.gacha?.hasPendingSale(msg.chatId, canonical)) {
        await msg.sendMessageToChat(msg.chatId, '.comprar');
        await this.dispatchCommand(msg, CommandName.BuyCard, '');
      } else {
        await msg.sendMessageToChat(msg.chatId, '.aceptar');
        await this.dispatchCommand(msg, CommandName.AcceptTrade, '');
      }
      return;
    }
    if (action.type === 'auto_roll_loop') {
      await msg.sendMessageToChat(
        msg.chatId,
        `.auto tiradas ${action.duration}${action.claimBest ? ' reclamar' : ''}`,
      );
      await this.handleStartAutoRollLoop(msg, action.duration, action.claimBest);
      return;
    }
    if (action.type === 'auto_cd_watcher') {
      await msg.sendMessageToChat(msg.chatId, `.auto cd ${action.duration}`);
      await this.handleStartAutoCdWatcher(msg, action.duration);
      return;
    }
    if (action.type === 'auto_periodic') {
      await msg.sendMessageToChat(
        msg.chatId,
        `.auto cada ${action.interval} ${action.duration} ${action.message}`,
      );
      await this.handleStartAutoPeriodic(msg, action.interval, action.duration, action.message);
      return;
    }
    if (action.type === 'cancel_autos') {
      if (!this.automation) return;
      await msg.sendMessageToChat(msg.chatId, '.auto parar');
      const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
      const count = this.automation.clearUserAutomations(canonical, msg.chatId);
      await msg.replyText(
        count > 0
          ? `🛑 Desactivé tus *${count}* automatización(es) / auto-tiradas en este chat.`
          : 'No tenías ninguna automatización o auto-tirada activa aquí.',
      );
      return;
    }
    if (action.type === 'auto_on_cmd') {
      const scopeSuffix = isAdminSpeaker && action.scope === 'all' ? ' todos' : '';
      const arg = `cmd ${action.command} ${action.delay} ${action.effect}${action.payload ? ` ${action.payload}` : ''}${scopeSuffix}`;
      await msg.sendMessageToChat(msg.chatId, `.auto ${arg}`);
      await this.handleAutoCommand(msg, arg);
      return;
    }
    if (action.type === 'auto_on_keyword') {
      const scopeSuffix = isAdminSpeaker && action.scope === 'all' ? ' todos' : '';
      const arg = `palabra "${action.keyword}" ${action.delay} ${action.effect}${action.payload ? ` ${action.payload}` : ''}${scopeSuffix}`;
      await msg.sendMessageToChat(msg.chatId, `.auto ${arg}`);
      await this.handleAutoCommand(msg, arg);
      return;
    }
    if (action.type === 'list_autos') {
      await msg.sendMessageToChat(msg.chatId, '.autos');
      await this.handleAutoCommand(msg, '');
      return;
    }
    if (action.type === 'del_auto') {
      await msg.sendMessageToChat(msg.chatId, `.auto borrar ${action.id}`);
      await this.handleAutoCommand(msg, `borrar ${action.id}`);
      return;
    }
    if (!this.gacha || !msg.isGroup) {
      return;
    }

    switch (action.type) {
      case 'search_anime':
        await msg.sendMessageToChat(msg.chatId, `.anime ${action.query}`);
        await this.handleGachaSearchSeriesCommand(msg, action.query, 'ANIME');
        return;

      case 'search_manga':
        await msg.sendMessageToChat(msg.chatId, `.manga ${action.query}`);
        await this.handleGachaSearchSeriesCommand(msg, action.query, 'MANGA');
        return;

      case 'search_game':
        await msg.sendMessageToChat(msg.chatId, `.juego ${action.query}`);
        await this.handleGachaSearchSeriesCommand(msg, action.query, 'GAME');
        return;

      case 'cpay': {
        const targetMessageId =
          msg.quotedMessageId ??
          this.gacha.getLatestClaimableDrop(msg.chatId, MEI_BOT_PLAYER_ID)?.messageId;
        if (!targetMessageId) {
          return;
        }
        await msg.sendMessageToChat(msg.chatId, '.cpay', targetMessageId);
        const outcome = this.gacha.claimDropPaid({
          messageId: targetMessageId,
          chatId: msg.chatId,
          claimerPhone: MEI_BOT_PLAYER_ID,
        });
        if (outcome.status === 'claimed') {
          const rarity = getRarityInfo(outcome.card.rarity);
          await msg.replyText(
            `💸 *Mei* usó \`.cpay\` (-${outcome.cost} 🪙) y reclamó a ${rarity.emoji} *${outcome.card.name}* (*${rarity.label}*)! Saldo Mei: *${outcome.remainingCoins.toLocaleString('en-US')} 🪙*.`,
          );
        }
        return;
      }

      case 'play': {
        if (this.autonomousPlayer) {
          await this.autonomousPlayer.runAutonomousTurn(
            msg.chatId,
            {
              sendGroupText: async (targetChatId, body, quotedId) => {
                await msg.sendMessageToChat(targetChatId, body, quotedId);
              },
              sendGroupImage: async (_targetChatId, image, caption) => {
                const id = await msg.replyImage(image, caption);
                return typeof id === 'string' && id.length > 0 ? id : null;
              },
            },
            true,
          );
          return;
        }
        await this.executeMeiAiAction(msg, { type: 'roll' }, isAdminSpeaker);
        return;
      }

      case 'roll': {
        await msg.sendMessageToChat(msg.chatId, '.r');
        const cd = this.gacha.getCooldownStatus(msg.chatId, MEI_BOT_PLAYER_ID);
        const rollsToDo = cd.noCdMode ? GACHA_MAX_ROLLS : Math.min(GACHA_MAX_ROLLS, cd.rollsLeft);
        if (rollsToDo <= 0) {
          await msg.replyText(
            `🎲 Ya me gasté mis *${GACHA_MAX_ROLLS} tiradas* aquí. Me recargan en *${formatDurationCompact(cd.rollResetInMs)}*.`,
          );
          return;
        }

        const seenInBatch = new Set<number>();
        for (let i = 0; i < rollsToDo; i += 1) {
          const outcome = await this.gacha.rollCard(msg.chatId, MEI_BOT_PLAYER_ID, seenInBatch);
          if (outcome.status !== 'rolled') {
            break;
          }
          seenInBatch.add(outcome.card.malId);
          const caption = formatCardRollCaption({
            card: outcome.card,
            rollerName: 'Mei',
            rollIndex: i + 1,
            totalRolls: rollsToDo,
            rollsLeft: outcome.rollsLeft,
            nextResetInMs: outcome.nextResetInMs,
            noCdMode: this.gacha.isNoCdMode(),
            isMei: true,
          });
          const framedImage = await frameCardImageWithRarity(
            outcome.imageBuffer,
            outcome.card.rarity,
            this.tempSandbox,
          );
          const sentMsgId = await msg.replyImage(framedImage, caption);
          if (typeof sentMsgId === 'string' && sentMsgId.length > 0) {
            this.gacha.registerActiveDrop({
              messageId: sentMsgId,
              chatId: msg.chatId,
              card: outcome.card,
              rollerPhone: MEI_BOT_PLAYER_ID,
            });
          }
        }
        return;
      }

      case 'claim': {
        const targetMessageId =
          msg.quotedMessageId ??
          this.gacha.getLatestClaimableDrop(msg.chatId, MEI_BOT_PLAYER_ID)?.messageId;
        if (!targetMessageId) {
          return;
        }
        await msg.sendMessageToChat(msg.chatId, '.c', targetMessageId);
        const outcome = this.gacha.claimDrop({
          messageId: targetMessageId,
          chatId: msg.chatId,
          claimerPhone: MEI_BOT_PLAYER_ID,
        });
        if (outcome.status === 'claimed') {
          const rarity = getRarityInfo(outcome.card.rarity);
          await msg.replyText(
            `🎉 *Mei* reclamó a ${rarity.emoji} *${outcome.card.name}* (*${rarity.label}* · ${outcome.card.value.toLocaleString('en-US')} 🪙)!`,
          );
        } else if (outcome.status === 'roller_protected') {
          await msg.replyText(
            `🛡️ Todavía está protegida por *${formatDurationCompact(outcome.retryAfterSeconds * 1000)}* para quien la tiró.`,
          );
        } else if (outcome.status === 'cooldown') {
          await msg.replyText(
            `⏳ Mi reclamo (\`.c\`) está en enfriamiento: me faltan *${formatDurationCompact(outcome.retryAfterMs)}*.`,
          );
        }
        return;
      }

      case 'cooldown': {
        await msg.sendMessageToChat(msg.chatId, '.cd');
        const cd = this.gacha.getCooldownStatus(msg.chatId, MEI_BOT_PLAYER_ID);
        const rollLine = cd.noCdMode
          ? '🎲 *Tiradas (`.r`):* ∞ — *Modo Sin CD ⚡*'
          : cd.rollsLeft === cd.maxRolls
            ? `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — *Listo ✅*`
            : `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — Recarga en *${formatDurationCompact(cd.rollResetInMs)}*`;
        const claimLine = cd.noCdMode
          ? '🃏 *Reclamar (`.c`):* *Listo — Modo Sin CD ⚡*'
          : cd.claimReady
            ? '🃏 *Reclamar (`.c`):* *Listo para reclamar ✅*'
            : `🃏 *Reclamar (\`.c\`):* En enfriamiento — Faltan *${formatDurationCompact(cd.claimRetryAfterMs)}*`;
        await msg.replyText(
          [
            '⏱️ *Enfriamiento de Mei (este grupo)*',
            rollLine,
            claimLine,
            `🪙 *Monedas aquí:* ${cd.coins.toLocaleString('en-US')}`,
          ].join('\n'),
        );
        return;
      }

      case 'inventory': {
        await msg.sendMessageToChat(msg.chatId, '.inv');
        const inv = this.gacha.getInventory(msg.chatId, MEI_BOT_PLAYER_ID);
        if (inv.items.length === 0) {
          await msg.replyText(
            formatInventoryMessage({
              ownerName: 'Mei',
              totalCards: 0,
              coins: inv.coins,
              items: [],
              isMei: true,
            }),
          );
          return;
        }

        const CHUNK_SIZE = 50;
        const totalChunks = Math.ceil(inv.items.length / CHUNK_SIZE);
        for (let page = 0; page < totalChunks; page += 1) {
          await msg.replyText(
            formatInventoryMessage({
              ownerName: 'Mei',
              totalCards: inv.totalCards,
              coins: inv.coins,
              items: inv.items,
              page: page + 1,
              pageSize: CHUNK_SIZE,
              isMei: true,
            }),
          );
        }
        return;
      }

      case 'card': {
        await msg.sendMessageToChat(msg.chatId, `.card ${action.slot}`);
        const found = await this.gacha.getCardForDisplay(msg.chatId, MEI_BOT_PLAYER_ID, action.slot);
        if (!found) {
          return;
        }
        const caption = formatCardInspectCaption({
          card: found.card,
          slot: found.slot,
          ownerName: 'Mei',
        });
        const framedImage = await frameCardImageWithRarity(
          found.imageBuffer,
          found.card.rarity,
          this.tempSandbox,
        );
        await msg.replyImage(framedImage, caption);
        return;
      }

      case 'sell': {
        await msg.sendMessageToChat(msg.chatId, `.vender ${action.slot}`);
        const outcome = this.gacha.sellCard(msg.chatId, MEI_BOT_PLAYER_ID, action.slot);
        if (outcome.status === 'sold') {
          const r = getRarityInfo(outcome.card.rarity);
          await msg.replyText(
            `💰 *Mei* vendió a ${r.emoji} *${outcome.card.name}* por *+${outcome.card.value.toLocaleString('en-US')} monedas* (saldo: *${outcome.newCoins.toLocaleString('en-US')} 🪙*).`,
          );
        }
        return;
      }

      case 'mei_trade': {
        const meiSlot = this.resolveUserCardSlot(msg.chatId, MEI_BOT_PLAYER_ID, undefined, action.meiCard);
        if (!meiSlot) {
          await msg.replyText(`No encontré *"${action.meiCard}"* en mi inventario de este grupo.`);
          return;
        }
        const rawPartner = action.partner.replace(/^@/, '').trim().toLowerCase();
        const speakerNameLower =
          this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId)?.toLowerCase() ?? '';
        const pushNameLower = msg.senderPushName?.trim().toLowerCase() ?? '';
        const isSpeakerRef =
          !rawPartner ||
          ['yo', 'me', 'mi', 'conmigo'].includes(rawPartner) ||
          (speakerNameLower !== '' && rawPartner === speakerNameLower) ||
          (pushNameLower !== '' && rawPartner === pushNameLower);

        const partnerPhone = isSpeakerRef
          ? normalizeCanonicalUserId(msg.senderId, msg.senderAltId)
          : await this.resolveTradeTargetPhone(msg, action.partner);
        if (!partnerPhone || partnerPhone === MEI_BOT_PLAYER_ID) {
          await msg.replyText(`No encontré al usuario *"${action.partner}"* registrado para tradear.`);
          return;
        }
        const theirSlot = this.resolveUserCardSlot(msg.chatId, partnerPhone, undefined, action.theirCard);
        if (!theirSlot) {
          await msg.replyText(`No encontré *"${action.theirCard}"* en el inventario de *${action.partner}*.`);
          return;
        }
        const partnerName = this.gemini.getRegisteredUsername(partnerPhone) ?? action.partner;
        await msg.sendMessageToChat(msg.chatId, `.trade ${partnerName} ${meiSlot} ${theirSlot}`);
        const res = this.gacha.proposeTrade({
          chatId: msg.chatId,
          proposerPhone: MEI_BOT_PLAYER_ID,
          targetPhone: partnerPhone,
          proposerSlot: meiSlot,
          targetSlot: theirSlot,
        });
        if (res.status === 'proposed') {
          await msg.replyText(
            formatTradeProposalMessage({
              proposerName: 'Mei',
              targetName: partnerName,
              proposerCard: res.trade.proposerCard,
              targetCard: res.trade.targetCard,
              proposerSlot: meiSlot,
              targetSlot: theirSlot,
              isMeiProposal: true,
            }),
          );
        } else {
          await msg.replyText('⚠️ No pude armar ese intercambio (revisa los números de carta).');
        }
        return;
      }

      case 'accept': {
        if (this.gacha.hasPendingTrade(msg.chatId, MEI_BOT_PLAYER_ID)) {
          await msg.sendMessageToChat(msg.chatId, '.aceptar');
          const outcome = this.gacha.acceptTrade({
            chatId: msg.chatId,
            acceptorPhone: MEI_BOT_PLAYER_ID,
          });
          if (outcome.status === 'accepted') {
            const proposerName =
              this.gemini.getRegisteredUsername(outcome.trade.proposerPhone) ?? 'Usuario';
            const rA = getRarityInfo(outcome.trade.proposerCard.rarity);
            const rB = getRarityInfo(outcome.trade.targetCard.rarity);
            await msg.replyText(
              [
                '✅ *¡Intercambio completado!*',
                `• *${proposerName}* recibió a ${rB.emoji} *${outcome.trade.targetCard.name}*`,
                `• *Mei* recibió a ${rA.emoji} *${outcome.trade.proposerCard.name}*`,
              ].join('\n'),
            );
          }
          return;
        }
        if (this.gacha.hasPendingSale(msg.chatId, MEI_BOT_PLAYER_ID)) {
          await msg.sendMessageToChat(msg.chatId, '.comprar');
          const outcome = this.gacha.acceptCardSale({
            chatId: msg.chatId,
            buyerPhone: MEI_BOT_PLAYER_ID,
          });
          if (outcome.status === 'completed') {
            const sellerName =
              this.gemini.getRegisteredUsername(outcome.sale.sellerPhone) ?? 'Usuario';
            const r = getRarityInfo(outcome.sale.card.rarity);
            await msg.replyText(
              `✅ *¡Compra completada!* *Mei* le compró a ${r.emoji} *${outcome.sale.card.name}* a *${sellerName}* por *${outcome.sale.price.toLocaleString('en-US')} monedas*.`,
            );
          }
        }
        return;
      }
    }
  }

  private buildStatusMessage(chatId: string): string {
    const uptimeSec = Math.floor((Date.now() - this.startedAt) / 1000);
    const hours = Math.floor(uptimeSec / 3600);
    const mins = Math.floor((uptimeSec % 3600) / 60);
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const bins = this.getBinariesStatus();
    const chatActive = this.gemini.isActiveSession(chatId);
    const authCount = this.auth.listAuthorizedChats().length;
    const blockedCount = this.auth.listBlockedChats().length;

    return [
      '⚡ *Estado de Mei*',
      `• En línea desde hace: ${hours}h ${mins}m`,
      `• Memoria: ~${memMb} MB`,
      `• Chats activos: ${authCount} | Bloqueados: ${blockedCount}`,
      `• IA global: ${this.gemini.isGlobalAiEnabled() ? 'Activa ✅' : 'Pausada ⏸️'}`,
      `• Motor IA: ${this.gemini.getActiveModelName()}`,
      `• Charla continua aquí: ${chatActive ? 'Activa 💬' : 'En pausa 💤'}`,
      `• FFmpeg: ${bins.ffmpeg.available ? '✅' : '❌'} | yt-dlp: ${bins.ytDlp.available ? '✅' : '⚠️'}`,
    ].join('\n');
  }

  private async handleGachaRollCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    await msg.sendTyping(true);
    try {
      const cd = this.gacha.getCooldownStatus(msg.chatId, canonicalUserId);
      const rollsToDo = cd.noCdMode ? GACHA_MAX_ROLLS : Math.min(GACHA_MAX_ROLLS, cd.rollsLeft);
      if (rollsToDo <= 0) {
        await msg.replyText(
          `🎲 *${username}*, ya gastaste tus *${GACHA_MAX_ROLLS} tiradas* en este grupo. Recargan en *${formatDurationCompact(cd.rollResetInMs)}* (usa \`.cd\` para consultar).`,
        );
        return;
      }

      const seenInBatch = new Set<number>();
      let delivered = 0;

      for (let i = 0; i < rollsToDo; i += 1) {
        try {
          const outcome = await this.gacha.rollCard(msg.chatId, canonicalUserId, seenInBatch);
          if (outcome.status === 'no_rolls') {
            if (delivered === 0) {
              await msg.replyText(
                `🎲 *${username}*, ya gastaste tus *${GACHA_MAX_ROLLS} tiradas* en este grupo. Recargan en *${formatDurationCompact(outcome.nextResetInMs)}* (usa \`.cd\` para consultar).`,
              );
            }
            break;
          }

          seenInBatch.add(outcome.card.malId);
          const caption = formatCardRollCaption({
            card: outcome.card,
            rollerName: username,
            rollIndex: i + 1,
            totalRolls: rollsToDo,
            rollsLeft: outcome.rollsLeft,
            nextResetInMs: outcome.nextResetInMs,
            noCdMode: this.gacha.isNoCdMode(),
          });
          const framedImage = await frameCardImageWithRarity(
            outcome.imageBuffer,
            outcome.card.rarity,
            this.tempSandbox,
          );

          const sentMsgId = await msg.replyImage(framedImage, caption);
          if (typeof sentMsgId === 'string' && sentMsgId.length > 0) {
            this.gacha.registerActiveDrop({
              messageId: sentMsgId,
              chatId: msg.chatId,
              card: outcome.card,
              rollerPhone: canonicalUserId,
            });
          }
          delivered += 1;
        } catch (err) {
          if (delivered === 0 && i === rollsToDo - 1) {
            throw err;
          }
          this.logger.warn(
            { chatId: msg.chatId, rollIndex: i + 1, err: err instanceof Error ? err.message : 'unknown' },
            'Transient failure on one card inside 3-roll .r batch; continuing batch',
          );
        }
      }
    } finally {
      await msg.sendTyping(false);
    }
  }

  private async handleGachaClaimCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    if (!msg.quotedMessageId) {
      await msg.replyText('🃏 Responde directamente a la foto de una carta tirada con `.r` usando `.c` para reclamarla.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    const outcome = this.gacha.claimDrop({
      messageId: msg.quotedMessageId,
      chatId: msg.chatId,
      claimerPhone: canonicalUserId,
    });

    switch (outcome.status) {
      case 'not_found':
        await msg.replyText('Esa no es una carta activa para reclamar (o ya expiró hace rato).');
        return;
      case 'expired':
        await msg.replyText('⏱️ Demasiado tarde, esa carta expiró tras 30 minutos sin reclamarse.');
        return;
      case 'already_claimed':
      case 'already_owned_in_group':
        await msg.replyText('😅 Te ganaron: esa carta ya pertenece a alguien en este grupo (no se repiten).');
        return;
      case 'roller_protected':
        await msg.replyText(
          `🛡️ Espera *${formatDurationCompact(outcome.retryAfterSeconds * 1000)}*: durante los primeros 2 minutos solo quien usó \`.r\` puede reclamarla.`,
        );
        return;
      case 'cooldown':
        await msg.replyText(
          `⏳ *${username}*, solo puedes reclamar gratis *1 carta cada 15 minutos*. Te faltan *${formatDurationCompact(outcome.retryAfterMs)}* (o responde con \`.cpay\` para reclamar ya por *${GACHA_CPAY_COST} 🪙*).`,
        );
        return;
      case 'claimed': {
        const rarity = getRarityInfo(outcome.card.rarity);
        await msg.replyText(
          `🎉 *${username}* reclamó a ${rarity.emoji} *${outcome.card.name}* (*${rarity.label}* · ${outcome.card.value.toLocaleString('en-US')} 🪙)! Revisa tu colección de este grupo con \`.inv\`.`,
        );
        return;
      }
    }
  }

  private async handleGachaClaimPayCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    if (!msg.quotedMessageId) {
      await msg.replyText(
        `💸 Responde directamente a la foto de una carta tirada con \`.r\` usando \`.cpay\` para reclamarla sin cooldown por *${GACHA_CPAY_COST} monedas*.`,
      );
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    const outcome = this.gacha.claimDropPaid({
      messageId: msg.quotedMessageId,
      chatId: msg.chatId,
      claimerPhone: canonicalUserId,
    });

    switch (outcome.status) {
      case 'not_found':
        await msg.replyText('Esa no es una carta activa para reclamar (o ya expiró hace rato).');
        return;
      case 'expired':
        await msg.replyText('⏱️ Demasiado tarde, esa carta expiró tras 30 minutos sin reclamarse.');
        return;
      case 'already_claimed':
      case 'already_owned_in_group':
        await msg.replyText('😅 Te ganaron: esa carta ya pertenece a alguien en este grupo (no se repiten).');
        return;
      case 'roller_protected':
        await msg.replyText(
          `🛡️ Espera *${formatDurationCompact(outcome.retryAfterSeconds * 1000)}*: durante los primeros 2 minutos solo quien usó \`.r\` puede reclamarla.`,
        );
        return;
      case 'insufficient_coins':
        await msg.replyText(
          `🪙 *${username}*, necesitas *${outcome.cost.toLocaleString('en-US')} monedas* para usar \`.cpay\` y solo tienes *${outcome.currentCoins.toLocaleString('en-US')} 🪙*. Vende alguna carta con \`.vender <nº>\`.`,
        );
        return;
      case 'claimed': {
        const rarity = getRarityInfo(outcome.card.rarity);
        await msg.replyText(
          `💸🎉 *${username}* pagó *${outcome.cost.toLocaleString('en-US')} 🪙* (\`.cpay\`) y reclamó sin cooldown a ${rarity.emoji} *${outcome.card.name}* (*${rarity.label}* · valor ${outcome.card.value.toLocaleString('en-US')} 🪙)!\n🪙 Saldo restante: *${outcome.remainingCoins.toLocaleString('en-US')} monedas*.`,
        );
        return;
      }
    }
  }

  private async handleGachaSearchSeriesCommand(
    msg: IncomingBotMessage,
    rawArgs: string,
    preferredType?: 'ANIME' | 'MANGA' | 'GAME',
  ): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const query = rawArgs.trim();
    if (!query) {
      await msg.replyText(
        '🔎 Indica el nombre o apodo del anime, manga o juego gacha.\nEjemplos: `.anime Chainsaw Man`, `.manga Berserk`, `.juego Honkai Star Rail` (o `.juego hsr`, `genshin`, `wuwa`, `zzz`, `blue archive`, `fgo`, `uma musume`).',
      );
      return;
    }

    await msg.sendTyping(true);
    try {
      let result = await this.gacha.searchSeriesCharacters(msg.chatId, query, preferredType);
      if (!result.found && preferredType) {
        result = await this.gacha.searchSeriesCharacters(msg.chatId, query);
      }

      if (!result.found) {
        await msg.replyText(
          `🔎 No encontré ningún anime, manga o juego gacha para *"${query}"*. Juegos gacha al día disponibles: *Honkai: Star Rail, Genshin Impact, Wuthering Waves, Zenless Zone Zero, Blue Archive, Fate/Grand Order y Uma Musume*.`,
        );
        return;
      }

      const typeLabel =
        result.mediaType === 'GAME'
          ? '🎮 Juego Gacha'
          : result.mediaType === 'MANGA'
            ? '📖 Manga'
            : '📺 Anime';
      const titleLine = result.titleEnglish
        ? `*${result.titleRomaji}* _(${result.titleEnglish})_`
        : `*${result.titleRomaji}*`;

      if (result.characters.length === 0) {
        await msg.replyText(
          `${typeLabel} encontrado: ${titleLine}\n⚠️ Esta obra figura en la base, pero no tiene personajes con imagen disponible para cartas.`,
        );
        return;
      }

      const ownedCount = result.characters.filter((c) => c.ownerPhone !== null).length;
      const freeCount = result.characters.length - ownedCount;
      const totalSummary =
        result.totalCharacters > result.characters.length
          ? `${result.characters.length} de ${result.totalCharacters} personajes totales`
          : `${result.characters.length} personaje(s)`;

      const charLines = result.characters.map(({ card, ownerPhone }) => {
        const rarity = getRarityInfo(card.rarity);
        let ownerLabel = '🟢 *Libre*';
        if (ownerPhone === MEI_BOT_PLAYER_ID) {
          ownerLabel = '🔒 *Mei*';
        } else if (ownerPhone) {
          const uname = this.gemini.getRegisteredUsername(ownerPhone) ?? formatUserIdLabel(ownerPhone);
          ownerLabel = `🔒 *${uname}*`;
        }
        return `${rarity.emoji} *${card.name}* (${rarity.label} · ${card.value.toLocaleString('en-US')} 🪙) — ${ownerLabel}`;
      });

      await msg.replyText(
        [
          `${typeLabel} disponible en cartas ✅`,
          `🎬 ${titleLine}`,
          `🃏 *Mostrando:* ${totalSummary} · 🟢 *Libres:* ${freeCount} · 🔒 *Reclamados aquí:* ${ownedCount}`,
          '',
          ...charLines,
        ].join('\n'),
      );
    } finally {
      await msg.sendTyping(false);
    }
  }

  private async handleGachaCooldownCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const cd = this.gacha.getCooldownStatus(msg.chatId, canonicalUserId);

    const rollLine = cd.noCdMode
      ? '🎲 *Tiradas (`.r`):* ∞ — *Modo Admin Sin CD ⚡*'
      : cd.rollsLeft === cd.maxRolls
        ? `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — *Listo ✅*`
        : cd.rollsLeft > 0
          ? `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — Recarga completa en *${formatDurationCompact(cd.rollResetInMs)}*`
          : `🎲 *Tiradas (\`.r\`):* 0/${cd.maxRolls} — Recarga en *${formatDurationCompact(cd.rollResetInMs)}*`;

    const claimLine = cd.noCdMode
      ? '🃏 *Reclamar (`.c`):* *Listo — Modo Admin Sin CD ⚡*'
      : cd.claimReady
        ? '🃏 *Reclamar (`.c`):* *Listo para reclamar ✅*'
        : `🃏 *Reclamar (\`.c\`):* En enfriamiento — Faltan *${formatDurationCompact(cd.claimRetryAfterMs)}*`;

    const dailyLine = cd.dailyReady
      ? '🎁 *Misión diaria (`.daily`):* *Disponible ✅*'
      : `🎁 *Misión diaria (\`.daily\`):* Ya cobrada — Reinicia en *${formatDurationCompact(cd.dailyResetInMs)}* (5:00 AM VET)`;

    await msg.replyText(
      [
        `⏱️ *Enfriamiento de ${username} (este grupo)*`,
        rollLine,
        claimLine,
        dailyLine,
        `🪙 *Monedas aquí:* ${cd.coins.toLocaleString('en-US')}`,
      ].join('\n'),
    );
  }

  private async handleGachaDailyCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 La misión diaria (`.daily`) solo funciona dentro de grupos.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const outcome = this.gacha.claimDailyMission(msg.chatId, canonicalUserId);

    if (outcome.status === 'already_claimed') {
      await msg.replyText(
        `⏳ *${username}*, ya completaste tu misión diaria en este grupo.\n🔄 Se reinicia en *${formatDurationCompact(outcome.nextResetInMs)}* (5:00 AM hora Venezuela) · Saldo actual: *${outcome.currentCoins.toLocaleString('en-US')} 🪙*.`,
      );
      return;
    }

    await msg.replyText(
      [
        `🎁 *¡Misión diaria completada, ${username}!*`,
        `📜 _${outcome.missionText}_`,
        `${outcome.tierEmoji} *Suerte:* ${outcome.tierLabel}`,
        `🪙 *Recompensa:* +*${outcome.rewardCoins.toLocaleString('en-US')} monedas*`,
        `💰 *Saldo en este grupo:* *${outcome.newCoins.toLocaleString('en-US')} 🪙*`,
        `🔄 _Próxima misión en ${formatDurationCompact(outcome.nextResetInMs)} (5:00 AM hora Venezuela)._`,
      ].join('\n'),
    );
  }

  private async handleGachaInventoryCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
    let rarityFilter: ReturnType<typeof parseRarityFilter> = null;
    let page = 1;

    for (const tok of tokens) {
      if (/^\d{1,3}$/.test(tok)) {
        page = Math.max(1, Number.parseInt(tok, 10));
      } else {
        const parsed = parseRarityFilter(tok);
        if (!parsed) {
          await msg.replyText(
            'Rareza no válida. Usa: `comun`, `raro`, `epico`, `legendario` o `mitico` (ej. `.inv legendario` o `.inv 2`).',
          );
          return;
        }
        rarityFilter = parsed;
      }
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const inv = this.gacha.getInventory(msg.chatId, canonicalUserId, rarityFilter ?? undefined);

    await msg.replyText(
      formatInventoryMessage({
        ownerName: username,
        totalCards: inv.totalCards,
        coins: inv.coins,
        items: inv.items,
        rarityFilter,
        page,
        pageSize: 50,
      }),
    );
  }

  private async handleGachaCardCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const trimmed = rawArgs.trim();
    if (!/^\d{1,5}$/.test(trimmed)) {
      await msg.replyText('Indica el número de tu carta: `.card <nº>` (revisa `.inv`).');
      return;
    }

    const slotNumber = Number.parseInt(trimmed, 10);
    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    await msg.sendTyping(true);
    try {
      const found = await this.gacha.getCardForDisplay(msg.chatId, canonicalUserId, slotNumber);
      if (!found) {
        await msg.replyText(`No encontré la carta *#${slotNumber}* en tu inventario de este grupo (\`.inv\`).`);
        return;
      }

      const caption = formatCardInspectCaption({
        card: found.card,
        slot: found.slot,
        ownerName: username,
      });
      const framedImage = await frameCardImageWithRarity(
        found.imageBuffer,
        found.card.rarity,
        this.tempSandbox,
      );

      await msg.replyImage(framedImage, caption);
    } finally {
      await msg.sendTyping(false);
    }
  }

  private async handleGachaSellCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }
    if (!msg.isGroup) {
      await msg.replyText('🃏 El sistema de cartas solo funciona dentro de grupos.');
      return;
    }

    const trimmed = rawArgs.trim();

    // Mode 1: Fast sell to system — `.vender <nº>`
    if (/^\d{1,5}$/.test(trimmed)) {
      const slotNumber = Number.parseInt(trimmed, 10);
      const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
      const outcome = this.gacha.sellCard(msg.chatId, canonicalUserId, slotNumber);

      if (outcome.status === 'not_found') {
        await msg.replyText(`No encontré la carta *#${slotNumber}* en tu colección.`);
        return;
      }

      const rarity = getRarityInfo(outcome.card.rarity);
      await msg.replyText(
        `💰 Vendiste a ${rarity.emoji} *${outcome.card.name}* por *+${outcome.card.value.toLocaleString('en-US')} monedas*.\n🪙 Saldo actual: *${outcome.newCoins.toLocaleString('en-US')} monedas*.`,
      );
      return;
    }

    // Mode 2: P2P sale to another player — `.vender <nº> @usuario <precio>` or `.vender @usuario <nº> <precio>`
    const slotFirst = /^(\d{1,5})\s+(.*?)\s+(\d{1,7})$/.exec(trimmed);
    const userFirst = !slotFirst ? /^(.*?)\s+(\d{1,5})\s+(\d{1,7})$/.exec(trimmed) : null;

    if (!slotFirst && !userFirst) {
      await msg.replyText(
        [
          '💰 *Formas de vender una carta:*',
          '• Al bot (precio base): `.vender <nº>`',
          '• A otro jugador: `.vender <nº> @usuario <precio>` *(precio libre, pero sin triplicar el valor base de la carta)*',
        ].join('\n'),
      );
      return;
    }

    if (!msg.isGroup) {
      await msg.replyText('💰 Para venderle una carta a otro jugador usa `.vender <nº> @usuario <precio>` dentro de un grupo.');
      return;
    }

    const sellerSlot = Number.parseInt((slotFirst ? slotFirst[1] : userFirst![2]) ?? '0', 10);
    const targetToken = ((slotFirst ? slotFirst[2] : userFirst![1]) ?? '').trim();
    const price = Number.parseInt((slotFirst ? slotFirst[3] : userFirst![3]) ?? '0', 10);

    const buyerPhone = await this.resolveTradeTargetPhone(msg, targetToken);
    if (!buyerPhone) {
      await msg.replyText(
        'No pude identificar al comprador. Menciónalo con `@usuario` o usa su username registrado.',
      );
      return;
    }

    if (buyerPhone !== MEI_BOT_PLAYER_ID && !this.gemini.isUserRegistered(buyerPhone)) {
      await msg.replyText('Ese jugador todavía no está registrado con `.user`.');
      return;
    }

    const sellerPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const sellerName = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const buyerName =
      buyerPhone === MEI_BOT_PLAYER_ID
        ? 'Mei'
        : this.gemini.getRegisteredUsername(buyerPhone) ?? 'Usuario';

    const outcome = this.gacha.proposeCardSale({
      chatId: msg.chatId,
      sellerPhone,
      buyerPhone,
      sellerSlot,
      price,
    });

    switch (outcome.status) {
      case 'self_sale':
        await msg.replyText('No puedes venderte una carta a ti mismo. Usa `.vender <nº>` para venderla al bot.');
        return;
      case 'card_not_found':
        await msg.replyText(`No tienes ninguna carta en la posición *#${sellerSlot}* (\`.inv\`).`);
        return;
      case 'invalid_price':
        await msg.replyText(`El precio debe ser al menos *1 moneda* (máximo *${outcome.maxPrice.toLocaleString('en-US')}*).`);
        return;
      case 'price_too_high':
        await msg.replyText(
          `⚠️ Ese precio es demasiado alto: el máximo permitido es *3x* el valor base de la carta (*${outcome.baseValue.toLocaleString('en-US')} 🪙*).\nMáximo permitido: *${outcome.maxPrice.toLocaleString('en-US')} monedas* (≤ 3x).`,
        );
        return;
      case 'buyer_insufficient_coins':
        await msg.replyText(
          `🪙 *${buyerName}* solo tiene *${outcome.buyerCoins.toLocaleString('en-US')} monedas* y necesita *${outcome.price.toLocaleString('en-US')}*.`,
        );
        return;
      case 'proposed': {
        const rarity = getRarityInfo(outcome.sale.card.rarity);
        const mentionJid = this.pickNonBotMentionJid(msg);
        await msg.replyText(
          [
            '🏷️ *Oferta de venta de carta*',
            `• *${sellerName}* vende: ${rarity.emoji} *${outcome.sale.card.name}* (*${rarity.label}* · base ${outcome.sale.card.value.toLocaleString('en-US')} 🪙)`,
            `• *Precio:* *${outcome.sale.price.toLocaleString('en-US')} monedas*`,
            `• *Comprador:* *${buyerName}*`,
            '',
            `*${buyerName}*, manda \`.comprar\` (o \`.aceptar\`) en los próximos *60 segundos* para comprarla.`,
          ].join('\n'),
          mentionJid ? [mentionJid] : undefined,
        );

        // If the sale is addressed to Mei, she evaluates it with her own judgment!
        if (
          buyerPhone === MEI_BOT_PLAYER_ID &&
          this.autonomousPlayer &&
          this.gemini.isGlobalAiEnabled()
        ) {
          const pauseMs = this.autonomousPlayer.getDecisionDelayMs();
          if (pauseMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, pauseMs));
          }
          const decision = this.autonomousPlayer.evaluateSale(outcome.sale);
          if (decision.accept) {
            await msg.sendMessageToChat(msg.chatId, '.comprar');
            const buyRes = this.gacha.acceptCardSale({
              chatId: msg.chatId,
              buyerPhone: MEI_BOT_PLAYER_ID,
            });
            if (buyRes.status === 'completed') {
              await msg.replyText(
                `${decision.reason}\n✅ *¡Compra completada!* *Mei* compró ${rarity.emoji} *${outcome.sale.card.name}* a *${sellerName}* por *${outcome.sale.price.toLocaleString('en-US')} monedas* (saldo Mei: ${buyRes.buyerNewCoins.toLocaleString('en-US')} 🪙).`,
              );
            }
          } else {
            this.gacha.declineCardSale(msg.chatId, MEI_BOT_PLAYER_ID);
            await msg.replyText(decision.reason);
          }
        }
        return;
      }
    }
  }

  private async handleGachaBuyCardCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }

    if (!msg.isGroup) {
      await msg.replyText('💰 Las compras entre jugadores se confirman dentro del grupo donde se ofreció la carta.');
      return;
    }

    const buyerPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const outcome = this.gacha.acceptCardSale({
      chatId: msg.chatId,
      buyerPhone,
    });

    switch (outcome.status) {
      case 'no_pending_sale':
        await msg.replyText('No tienes ninguna oferta de compra pendiente en este grupo.');
        return;
      case 'expired':
        await msg.replyText('⏱️ La oferta de venta expiró (dura 60 segundos). Pide que vuelvan a usar `.vender`.');
        return;
      case 'card_changed':
        await msg.replyText('⚠️ La compra se canceló porque el vendedor ya no tiene esa carta.');
        return;
      case 'insufficient_coins':
        await msg.replyText(
          `🪙 No te alcanzan las monedas: tienes *${outcome.buyerCoins.toLocaleString('en-US')}* y necesitas *${outcome.price.toLocaleString('en-US')}*.`,
        );
        return;
      case 'completed': {
        const sellerName = this.gemini.getRegisteredUsername(outcome.sale.sellerPhone) ?? 'Usuario';
        const buyerName = this.gemini.getRegisteredUsername(outcome.sale.buyerPhone) ?? 'Usuario';
        const rarity = getRarityInfo(outcome.sale.card.rarity);
        await msg.replyText(
          [
            '✅ *¡Venta completada!*',
            `• *${buyerName}* compró ${rarity.emoji} *${outcome.sale.card.name}* a *${sellerName}* por *${outcome.sale.price.toLocaleString('en-US')} monedas*.`,
            `• Saldo de *${buyerName}*: ${outcome.buyerNewCoins.toLocaleString('en-US')} 🪙 | Saldo de *${sellerName}*: ${outcome.sellerNewCoins.toLocaleString('en-US')} 🪙`,
          ].join('\n'),
        );
        return;
      }
    }
  }

  private async handleGachaTradeCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }

    if (!msg.isGroup) {
      await msg.replyText('🤝 Los intercambios (`.trade`) solo funcionan dentro de grupos.');
      return;
    }

    const match = /^(.*)\s+(\d{1,5})\s+(\d{1,5})$/.exec(rawArgs.trim());
    if (!match) {
      await msg.replyText(
        'Uso: `.trade @usuario <tu_nº> <su_nº>`\nEjemplo: `.trade @usuario 2 1` (tu carta #2 por su carta #1).',
      );
      return;
    }

    const targetToken = (match[1] ?? '').trim();
    const proposerSlot = Number.parseInt(match[2] ?? '0', 10);
    const targetSlot = Number.parseInt(match[3] ?? '0', 10);

    const targetPhone = await this.resolveTradeTargetPhone(msg, targetToken);
    if (!targetPhone) {
      await msg.replyText(
        'No pude identificar al usuario destino. Menciónalo con `@usuario` o usa su username registrado.',
      );
      return;
    }

    if (targetPhone !== MEI_BOT_PLAYER_ID && !this.gemini.isUserRegistered(targetPhone)) {
      await msg.replyText('Esa persona todavía no está registrada con `.user`.');
      return;
    }

    const proposerPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const proposerName = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const targetName =
      targetPhone === MEI_BOT_PLAYER_ID
        ? 'Mei'
        : this.gemini.getRegisteredUsername(targetPhone) ?? 'Usuario';

    const outcome = this.gacha.proposeTrade({
      chatId: msg.chatId,
      proposerPhone,
      targetPhone,
      proposerSlot,
      targetSlot,
    });

    if (outcome.status === 'self_trade') {
      await msg.replyText('No puedes intercambiar cartas contigo mismo.');
      return;
    }
    if (outcome.status === 'proposer_card_not_found') {
      await msg.replyText(`No tienes ninguna carta en la posición *#${proposerSlot}* (\`.inv\`).`);
      return;
    }
    if (outcome.status === 'target_card_not_found') {
      await msg.replyText(`*${targetName}* no tiene ninguna carta en la posición *#${targetSlot}*.`);
      return;
    }

    const rA = getRarityInfo(outcome.trade.proposerCard.rarity);
    const rB = getRarityInfo(outcome.trade.targetCard.rarity);
    const mentionJid = this.pickNonBotMentionJid(msg);

    await msg.replyText(
      formatTradeProposalMessage({
        proposerName,
        targetName,
        proposerCard: outcome.trade.proposerCard,
        targetCard: outcome.trade.targetCard,
        proposerSlot,
        targetSlot,
      }),
      mentionJid ? [mentionJid] : undefined,
    );

    // If the trade is addressed to Mei, she evaluates it with her own judgment!
    if (
      targetPhone === MEI_BOT_PLAYER_ID &&
      this.autonomousPlayer &&
      this.gemini.isGlobalAiEnabled()
    ) {
      const pauseMs = this.autonomousPlayer.getDecisionDelayMs();
      if (pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
      const decision = this.autonomousPlayer.evaluateTrade(outcome.trade);
      if (decision.accept) {
        await msg.sendMessageToChat(msg.chatId, '.aceptar');
        const tradeRes = this.gacha.acceptTrade({
          chatId: msg.chatId,
          acceptorPhone: MEI_BOT_PLAYER_ID,
        });
        if (tradeRes.status === 'accepted') {
          await msg.replyText(
            [
              decision.reason,
              '✅ *¡Intercambio completado!*',
              `• *${proposerName}* recibió a ${rB.emoji} *${outcome.trade.targetCard.name}*`,
              `• *Mei* recibió a ${rA.emoji} *${outcome.trade.proposerCard.name}*`,
            ].join('\n'),
          );
        }
      } else {
        this.gacha.declineTrade(msg.chatId, MEI_BOT_PLAYER_ID);
        await msg.replyText(decision.reason);
      }
    }
  }

  private async handleGachaAcceptTradeCommand(msg: IncomingBotMessage): Promise<void> {
    if (!this.gacha) {
      await msg.replyText('El minijuego de cartas no esta activado en esta instancia.');
      return;
    }

    if (!msg.isGroup) {
      await msg.replyText('🤝 Los intercambios solo se confirman dentro del grupo donde se propusieron.');
      return;
    }

    const acceptorPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    // If user has no pending trade but DOES have a pending P2P card purchase, `.aceptar` confirms it too
    if (
      !this.gacha.hasPendingTrade(msg.chatId, acceptorPhone) &&
      this.gacha.hasPendingSale(msg.chatId, acceptorPhone)
    ) {
      await this.handleGachaBuyCardCommand(msg);
      return;
    }

    const outcome = this.gacha.acceptTrade({
      chatId: msg.chatId,
      acceptorPhone,
    });

    if (outcome.status === 'no_pending_trade') {
      await msg.replyText('No tienes ninguna propuesta de intercambio pendiente en este grupo.');
      return;
    }
    if (outcome.status === 'expired') {
      await msg.replyText('⏱️ La propuesta de intercambio expiró (dura 60 segundos). Pidan un nuevo `.trade`.');
      return;
    }
    if (outcome.status === 'cards_changed') {
      await msg.replyText('⚠️ El intercambio se canceló porque una de las cartas ya no está disponible.');
      return;
    }

    const proposerName = this.gemini.getRegisteredUsername(outcome.trade.proposerPhone) ?? 'Usuario';
    const targetName = this.gemini.getRegisteredUsername(outcome.trade.targetPhone) ?? 'Usuario';
    const rA = getRarityInfo(outcome.trade.proposerCard.rarity);
    const rB = getRarityInfo(outcome.trade.targetCard.rarity);

    await msg.replyText(
      [
        '✅ *¡Intercambio completado!*',
        `• *${proposerName}* recibió a ${rB.emoji} *${outcome.trade.targetCard.name}*`,
        `• *${targetName}* recibió a ${rA.emoji} *${outcome.trade.proposerCard.name}*`,
      ].join('\n'),
    );
  }

  private pickNonBotMentionJid(msg: IncomingBotMessage): string | null {
    const botSet = new Set(msg.botMentionTokens);
    return (
      msg.mentionedJids.find((j) => {
        const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
        return !botSet.has(u);
      }) ?? null
    );
  }

  private async resolveTradeTargetPhone(
    msg: IncomingBotMessage,
    targetToken: string,
  ): Promise<string | null> {
    const cleanToken = targetToken.replace(/^@/, '').trim();
    const mentionedJid = this.pickNonBotMentionJid(msg);

    // 1) Non-bot mention always wins
    if (mentionedJid) {
      if (msg.isGroup && msg.resolveGroupParticipantPhone) {
        const resolved = await msg.resolveGroupParticipantPhone(msg.chatId, mentionedJid);
        if (resolved) {
          return resolved;
        }
      }
      return normalizeCanonicalUserId(mentionedJid);
    }

    // 2) Explicit reference to Mei by name or bot mention token
    const tokenDigits = cleanToken.replace(/[^\d]/g, '');
    if (
      cleanToken.toLowerCase() === 'mei' ||
      (tokenDigits.length > 0 && msg.botMentionTokens.includes(tokenDigits))
    ) {
      return MEI_BOT_PLAYER_ID;
    }

    // 3) Explicit non-empty token: resolve registered username first, then phone digits
    if (cleanToken) {
      const byUsername = this.gemini.findUserByUsername(cleanToken);
      if (byUsername) {
        return byUsername.userId;
      }

      if (tokenDigits.length >= 7 && tokenDigits.length <= 15) {
        return tokenDigits;
      }

      return null;
    }

    // 4) Only if token is empty AND the bot was mentioned, target Mei
    if (
      msg.isMentionedBot ||
      msg.mentionedJids.some((j) => {
        const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
        return msg.botMentionTokens.includes(u);
      })
    ) {
      return MEI_BOT_PLAYER_ID;
    }

    return null;
  }

  private async handleKickCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!msg.isGroup) {
      await msg.replyText('👥 `.kick` solo funciona dentro de grupos.');
      return;
    }
    if (!msg.isBotGroupAdmin || !msg.kickGroupParticipant) {
      await msg.replyText('⚠️ La función de expulsar participantes no está disponible en este cliente.');
      return;
    }

    const botIsAdmin = await msg.isBotGroupAdmin(msg.chatId);
    if (!botIsAdmin) {
      await msg.replyText('⚠️ Necesito ser *administradora del grupo* para poder sacar a alguien.');
      return;
    }

    const target = await this.resolveRegisteredUserTarget(msg, rawArgs.trim());
    if (!target) {
      await msg.replyText(
        'Indica a quién sacar mencionándolo (`@usuario`), respondiendo su mensaje, o con su username/teléfono. Ej: `.kick @Juan`',
      );
      return;
    }

    if (this.auth.isPrincipalTarget(target.userId)) {
      await msg.replyText('No puedo sacar al admin principal del grupo.');
      return;
    }
    if (msg.botMentionTokens.includes(target.userId)) {
      await msg.replyText('No me voy a sacar a mí misma con `.kick` (usa `.admin quitar` si quieres que salga).');
      return;
    }

    const res = await msg.kickGroupParticipant(msg.chatId, target.userId);
    if (!res.ok) {
      await msg.replyText(
        res.reason === 'not_in_group'
          ? `No encontré a *${target.label}* dentro de este grupo.`
          : `⚠️ No pude sacar a *${target.label}* (verifica mis permisos de admin en el grupo).`,
      );
      return;
    }

    await msg.replyText(`👢 Listo, saqué a *${target.label}* del grupo.`);
  }

  private async handleAddCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!msg.isGroup) {
      await msg.replyText('👥 `.add` solo funciona dentro de grupos.');
      return;
    }
    if (!msg.isBotGroupAdmin || !msg.addGroupParticipant) {
      await msg.replyText('⚠️ La función de añadir participantes no está disponible en este cliente.');
      return;
    }

    const botIsAdmin = await msg.isBotGroupAdmin(msg.chatId);
    if (!botIsAdmin) {
      await msg.replyText('⚠️ Necesito ser *administradora del grupo* para poder añadir a alguien.');
      return;
    }

    const cleanArg = rawArgs.trim();
    if (!cleanArg) {
      await msg.replyText(
        'Indica el número con código de país (o username registrado) a añadir. Ej: `.add 584141234567` o `.add Juan`',
      );
      return;
    }

    let phoneDigits = '';
    const byUsername = this.gemini.findUserByUsername(cleanArg.replace(/^@/, ''));
    if (byUsername && /^\d{7,15}$/.test(byUsername.userId)) {
      phoneDigits = byUsername.userId;
    } else {
      phoneDigits = cleanArg.replace(/[^\d]/g, '');
    }

    if (phoneDigits.length < 7 || phoneDigits.length > 15) {
      await msg.replyText(
        'Número inválido. Pásalo con código de país sin símbolos (ej. `.add 584141234567`) o un username registrado.',
      );
      return;
    }

    const res = await msg.addGroupParticipant(msg.chatId, phoneDigits);
    if (!res.ok) {
      if (res.status === '403') {
        await msg.replyText(
          `🔒 No pude añadir directamente a *+${phoneDigits}* porque su privacidad de WhatsApp bloquea que lo agreguen a grupos (necesita invitación).`,
        );
        return;
      }
      if (res.status === '409') {
        await msg.replyText(`ℹ️ *+${phoneDigits}* ya está dentro de este grupo.`);
        return;
      }
      await msg.replyText(
        `⚠️ No pude añadir a *+${phoneDigits}* al grupo (verifica el número o los permisos del grupo).`,
      );
      return;
    }

    await msg.replyText(`➕ Listo, añadí a *+${phoneDigits}* al grupo.`);
  }

  private async handleRulesCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.automation) {
      await msg.replyText('El motor de reglas automáticas no está activado en esta instancia.');
      return;
    }

    const trimmed = rawArgs.trim();
    const resolveLabel = (uid: string): string =>
      this.gemini.getRegisteredUsername(uid) ?? formatUserIdLabel(uid);

    // `.reglas` or `.reglas ls` -> list active rules
    if (!trimmed || ['ls', 'list', 'lista', 'ver'].includes(trimmed.toLowerCase())) {
      const rules = this.automation.listAdminRules(msg.isGroup ? msg.chatId : undefined);
      const lines = [
        `📜 *Reglas automáticas activas (${rules.length}):*`,
        ...(rules.length > 0
          ? rules.map((r) => `  • ${formatAdminRuleSummary(r, resolveLabel)}`)
          : ['  _(ninguna regla configurada todavía)_']),
        '',
        '📌 *Cómo crear reglas (o dímelo hablando normal como admin):*',
        '• `.regla limite .yt 3 1d ban 1h` _(o añade `@usuario` / username al final)_',
        '• `.regla insultos ban 30m` _(o `kick`)_',
        '• `.regla palabra "spam" ban 1h`',
        '• `.regla borrar <id>`',
      ];
      await msg.replyText(lines.join('\n'));
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const sub = (tokens[0] ?? '').toLowerCase();

    // `.regla borrar <id>`
    if (['borrar', 'del', 'delete', 'quitar', 'rm'].includes(sub)) {
      const id = Number.parseInt(tokens[1] ?? '', 10);
      if (!Number.isInteger(id) || id <= 0) {
        await msg.replyText('Indica el ID de la regla a borrar. Ej: `.regla borrar 1`');
        return;
      }
      const deleted = this.automation.deleteAdminRule(id);
      await msg.replyText(
        deleted ? `🗑️ Regla *#${id}* eliminada.` : `No encontré ninguna regla activa con ID *#${id}*.`,
      );
      return;
    }

    const scopeChatId = msg.isGroup ? msg.chatId : '*';
    const createdBy = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    // `.regla limite <cmd> <count> <window> <ban <dur> | kick> [target]`
    if (['limite', 'limit', 'cmd'].includes(sub)) {
      const cmdRaw = (tokens[1] ?? '').replace(/^\.+/, '').toLowerCase();
      const count = Number.parseInt(tokens[2] ?? '0', 10);
      const windowMs = parseFlexibleDurationMs(tokens[3] ?? '');
      const actionToken = (tokens[4] ?? '').toLowerCase();

      if (!cmdRaw || !Number.isInteger(count) || count < 1 || !windowMs) {
        await msg.replyText(
          'Formato: `.regla limite <comando> <veces> <ventana> <ban <tiempo>|kick> [usuario]`\nEj: `.regla limite .yt 3 1d ban 1h` o `.regla limite .yt 3 1d ban 1h Juan`',
        );
        return;
      }

      let actionType: 'ban' | 'kick' = 'ban';
      let actionDurationMs = TEMP_BAN_DURATION_MS;
      let targetTokenIdx = 5;

      if (['kick', 'sacar', 'expulsar'].includes(actionToken)) {
        actionType = 'kick';
        actionDurationMs = 0;
        targetTokenIdx = 5;
      } else if (actionToken === 'ban') {
        const parsedDur = parseFlexibleDurationMs(tokens[5] ?? '');
        if (!parsedDur) {
          await msg.replyText('Indica la duración del ban. Ej: `.regla limite .yt 3 1d ban 1h`');
          return;
        }
        actionDurationMs = parsedDur;
        targetTokenIdx = 6;
      } else {
        const parsedDur = parseFlexibleDurationMs(actionToken);
        if (!parsedDur) {
          await msg.replyText('La acción debe ser `ban <tiempo>` o `kick`.');
          return;
        }
        actionDurationMs = parsedDur;
        targetTokenIdx = 5;
      }

      const rawTarget = tokens.slice(targetTokenIdx).join(' ').trim();
      let targetUserId = '*';
      if (rawTarget && !['*', 'todos', 'all', 'cualquiera'].includes(rawTarget.toLowerCase())) {
        const resolved = await this.resolveRegisteredUserTarget(msg, rawTarget);
        if (!resolved) {
          await msg.replyText(`No pude identificar al usuario *"${rawTarget}"* para la regla.`);
          return;
        }
        targetUserId = resolved.userId;
      }

      const created = this.automation.addAdminRule({
        chatId: scopeChatId,
        ruleType: 'cmd_limit',
        targetUserId,
        triggerValue: cmdRaw,
        thresholdCount: count,
        windowMs,
        actionType,
        actionDurationMs,
        createdBy,
      });

      if (!created.ok) {
        await msg.replyText(
          created.reason === 'limit_reached'
            ? '⚠️ Ya alcanzaste el límite de reglas activas. Borra alguna con `.regla borrar <id>`.'
            : '⚠️ No pude guardar esa regla; revisa el comando y parámetros.',
        );
        return;
      }

      await msg.replyText(`✅ Regla guardada:\n${formatAdminRuleSummary(created.rule, resolveLabel)}`);
      return;
    }

    // `.regla insultos <ban <dur> | kick> [target]`
    if (['insulto', 'insultos', 'insult'].includes(sub)) {
      const actionToken = (tokens[1] ?? 'ban').toLowerCase();
      let actionType: 'ban' | 'kick' = 'ban';
      let actionDurationMs = TEMP_BAN_DURATION_MS;
      let targetIdx = 2;

      if (['kick', 'sacar', 'expulsar'].includes(actionToken)) {
        actionType = 'kick';
        actionDurationMs = 0;
        targetIdx = 2;
      } else if (actionToken === 'ban') {
        const parsedDur = parseFlexibleDurationMs(tokens[2] ?? '30m');
        actionDurationMs = parsedDur ?? TEMP_BAN_DURATION_MS;
        targetIdx = parsedDur ? 3 : 2;
      } else {
        const parsedDur = parseFlexibleDurationMs(actionToken);
        if (parsedDur) {
          actionDurationMs = parsedDur;
          targetIdx = 2;
        }
      }

      const rawTarget = tokens.slice(targetIdx).join(' ').trim();
      let targetUserId = '*';
      if (rawTarget && !['*', 'todos', 'all', 'cualquiera'].includes(rawTarget.toLowerCase())) {
        const resolved = await this.resolveRegisteredUserTarget(msg, rawTarget);
        if (resolved) {
          targetUserId = resolved.userId;
        }
      }

      const created = this.automation.addAdminRule({
        chatId: scopeChatId,
        ruleType: 'insult_mei',
        targetUserId,
        actionType,
        actionDurationMs,
        createdBy,
      });
      if (!created.ok) {
        await msg.replyText('⚠️ No pude guardar la regla (límite alcanzado o formato inválido).');
        return;
      }
      await msg.replyText(`✅ Regla guardada:\n${formatAdminRuleSummary(created.rule, resolveLabel)}`);
      return;
    }

    // `.regla palabra "<frase>" <ban <dur> | kick>`
    if (['palabra', 'keyword', 'frase'].includes(sub)) {
      const rest = trimmed.slice(sub.length).trim();
      const quotedMatch = /^"([^"]{2,80})"\s+([\s\S]+)$/.exec(rest);
      let keyword = '';
      let actionRest = '';
      if (quotedMatch) {
        keyword = (quotedMatch[1] ?? '').trim();
        actionRest = (quotedMatch[2] ?? '').trim();
      } else {
        const restTokens = rest.split(/\s+/);
        keyword = (restTokens[0] ?? '').trim();
        actionRest = restTokens.slice(1).join(' ').trim();
      }

      if (keyword.length < 2) {
        await msg.replyText('Formato: `.regla palabra "frase" ban 30m` o `.regla palabra "frase" kick`');
        return;
      }

      const actTokens = actionRest.split(/\s+/);
      const firstAct = (actTokens[0] ?? 'ban').toLowerCase();
      const actionType: 'ban' | 'kick' = ['kick', 'sacar', 'expulsar'].includes(firstAct) ? 'kick' : 'ban';
      const actionDurationMs =
        actionType === 'ban'
          ? (parseFlexibleDurationMs(actTokens[1] ?? actTokens[0] ?? '30m') ?? TEMP_BAN_DURATION_MS)
          : 0;

      const created = this.automation.addAdminRule({
        chatId: scopeChatId,
        ruleType: 'keyword_trigger',
        targetUserId: '*',
        triggerValue: keyword,
        actionType,
        actionDurationMs,
        createdBy,
      });
      if (!created.ok) {
        await msg.replyText('⚠️ No pude guardar la regla (límite alcanzado o palabra muy corta).');
        return;
      }
      await msg.replyText(`✅ Regla guardada:\n${formatAdminRuleSummary(created.rule, resolveLabel)}`);
      return;
    }

    await msg.replyText(
      'Subcomando de `.regla` no reconocido. Usa `.reglas` para ver tus reglas y ejemplos de uso.',
    );
  }

  private async applyTriggeredAdminRule(
    msg: IncomingBotMessage,
    targetUserId: string,
    rule: AdminRuleRecord,
    reasonDetail: string,
  ): Promise<void> {
    if (this.auth.isPrincipalTarget(targetUserId)) {
      return;
    }
    const label = this.gemini.getRegisteredUsername(targetUserId) ?? formatUserIdLabel(targetUserId);

    if (rule.actionType === 'kick' && msg.isGroup && msg.isBotGroupAdmin && msg.kickGroupParticipant) {
      const botIsAdmin = await msg.isBotGroupAdmin(msg.chatId);
      if (botIsAdmin) {
        const res = await msg.kickGroupParticipant(msg.chatId, targetUserId);
        if (res.ok) {
          await msg.replyText(
            `⚖️ *Regla #${rule.id} aplicada:* *${label}* ${reasonDetail} → expulsado del grupo.`,
          );
          return;
        }
      }
      // Fallback to 30m bot ban if Mei isn't group admin
      const fallbackMs = rule.actionDurationMs > 0 ? rule.actionDurationMs : TEMP_BAN_DURATION_MS;
      this.gemini.banUserTemporarily(targetUserId, fallbackMs, 'mei_rule');
      await msg.replyText(
        `⚖️ *Regla #${rule.id} aplicada:* *${label}* ${reasonDetail} → no soy admin del grupo para expulsarlo, así que quedó baneado del bot por *${formatDurationCompact(fallbackMs)}*.`,
      );
      return;
    }

    const durationMs = rule.actionDurationMs > 0 ? rule.actionDurationMs : TEMP_BAN_DURATION_MS;
    this.gemini.banUserTemporarily(targetUserId, durationMs, 'mei_rule');
    await msg.replyText(
      `⚖️ *Regla #${rule.id} aplicada:* *${label}* ${reasonDetail} → baneado del bot por *${formatDurationCompact(durationMs)}*.`,
    );
  }

  private async handleRemindCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.automation) {
      await msg.replyText('El sistema de recordatorios no está activado en esta instancia.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const userJid = msg.senderId.includes('@') ? msg.senderId : `${canonicalUserId}@s.whatsapp.net`;
    const trimmed = rawArgs.trim();

    if (!trimmed) {
      await msg.replyText(
        '⏰ Usa:\n• `.recordar cd` — Te aviso apenas se reinicie tu cooldown de cartas (`.r` / `.c`)\n• `.recordar <tiempo> <mensaje>` — Ej: `.recordar 20m tirar cartas`\n• `.recordatorios` — Ver o borrar tus avisos pendientes',
      );
      return;
    }

    const low = trimmed.toLowerCase();
    // 1) Cooldown reminder (`.recordar cd` / `.recordar r` / `.recordar c`)
    if (['cd', 'cooldown', 'r', 'roll', 'tiradas', 'c', 'claim', 'reclamo', 'cartas'].includes(low)) {
      if (!this.gacha || !msg.isGroup) {
        await msg.replyText('🃏 El aviso de cooldown de cartas solo aplica dentro de grupos.');
        return;
      }

      const cd = this.gacha.getCooldownStatus(msg.chatId, canonicalUserId);
      if (cd.noCdMode) {
        await msg.replyText('⚡ Ahora mismo está activo el modo *Sin CD*, ya puedes tirar y reclamar.');
        return;
      }

      let delayMs = 0;
      let kind: 'cd_roll' | 'cd_claim' | 'cd_any' = 'cd_any';
      let notifyMsg = '';

      if (['r', 'roll', 'tiradas'].includes(low)) {
        kind = 'cd_roll';
        delayMs = cd.rollResetInMs;
        notifyMsg = 'ya se recargaron tus tiradas (`.r` listo).';
      } else if (['c', 'claim', 'reclamo'].includes(low)) {
        kind = 'cd_claim';
        delayMs = cd.claimRetryAfterMs;
        notifyMsg = 'ya puedes volver a reclamar carta gratis (`.c` listo).';
      } else {
        kind = 'cd_any';
        const candidates: Array<{ ms: number; label: string }> = [];
        if (cd.rollsLeft < cd.maxRolls && cd.rollResetInMs > 0) {
          candidates.push({ ms: cd.rollResetInMs, label: 'tus tiradas (`.r`)' });
        }
        if (!cd.claimReady && cd.claimRetryAfterMs > 0) {
          candidates.push({ ms: cd.claimRetryAfterMs, label: 'tu reclamo gratis (`.c`)' });
        }
        if (candidates.length === 0) {
          await msg.replyText(`✅ *${username}*, ya tienes tanto \`.r\` (${cd.rollsLeft}/${cd.maxRolls}) como \`.c\` listos ahora mismo.`);
          return;
        }
        candidates.sort((a, b) => a.ms - b.ms);
        delayMs = candidates[0]!.ms;
        notifyMsg = `ya se reinició tu cooldown: ${candidates.map((c) => c.label).join(' y ')} listo.`;
      }

      if (delayMs <= 0) {
        await msg.replyText(`✅ *${username}*, ese cooldown ya está listo ahora mismo.`);
        return;
      }

      const scheduled = this.automation.scheduleReminder({
        chatId: msg.chatId,
        userId: canonicalUserId,
        userJid,
        username,
        kind,
        message: notifyMsg,
        delayMs: Math.max(15_000, delayMs),
      });

      if (!scheduled.ok) {
        await msg.replyText(
          scheduled.reason === 'too_many'
            ? '⚠️ Ya tienes 8 recordatorios activos. Cancela alguno con `.recordatorios borrar <id>`.'
            : '⚠️ No pude programar ese aviso.',
        );
        return;
      }

      await msg.replyText(
        `⏰ Listo *${username}*, te aviso aquí en *${formatDurationCompact(delayMs)}* cuando se reinicie tu cooldown (ID *#${scheduled.reminder.id}*).`,
      );
      return;
    }

    // 2) Custom timed reminder: `.recordar <tiempo> <mensaje>`
    const firstSpace = trimmed.indexOf(' ');
    if (firstSpace <= 0) {
      await msg.replyText(
        'Indica el tiempo y el mensaje. Ejemplo: `.recordar 15m revisar mis cartas` o `.recordar cd`.',
      );
      return;
    }

    const durationToken = trimmed.slice(0, firstSpace).trim();
    const reminderText = trimmed.slice(firstSpace + 1).trim();
    const delayMs = parseFlexibleDurationMs(durationToken);

    if (!delayMs || !reminderText) {
      await msg.replyText(
        'Tiempo inválido. Usa formatos como `30s`, `15m`, `2h`, `1d`. Ej: `.recordar 20m revisar las cartas`.',
      );
      return;
    }

    const scheduled = this.automation.scheduleReminder({
      chatId: msg.chatId,
      userId: canonicalUserId,
      userJid,
      username,
      kind: 'custom',
      message: reminderText,
      delayMs,
    });

    if (!scheduled.ok) {
      await msg.replyText(
        scheduled.reason === 'too_many'
          ? '⚠️ Ya tienes 8 recordatorios pendientes. Borra alguno con `.recordatorios borrar <id>`.'
          : '⚠️ El tiempo debe estar entre *15 segundos* y *30 días*.',
      );
      return;
    }

    await msg.replyText(
      `⏰ Anotado *${username}*, en *${formatDurationCompact(delayMs)}* te aviso por aquí: *"${scheduled.reminder.message}"* (ID *#${scheduled.reminder.id}*).`,
    );
  }

  private async handleRemindersCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.automation) {
      await msg.replyText('El sistema de recordatorios no está activado en esta instancia.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const trimmed = rawArgs.trim();

    if (trimmed) {
      const tokens = trimmed.split(/\s+/);
      const sub = (tokens[0] ?? '').toLowerCase();
      if (['borrar', 'del', 'delete', 'cancelar', 'quitar', 'rm'].includes(sub)) {
        const id = Number.parseInt(tokens[1] ?? '', 10);
        if (!Number.isInteger(id) || id <= 0) {
          await msg.replyText('Indica el ID del recordatorio a cancelar. Ej: `.recordatorios borrar 2`');
          return;
        }
        const ok = this.automation.cancelUserReminder(canonicalUserId, id);
        await msg.replyText(
          ok
            ? `🗑️ Recordatorio *#${id}* cancelado.`
            : `No encontré ningún recordatorio pendiente tuyo con ID *#${id}*.`,
        );
        return;
      }
    }

    const pending = this.automation.listUserReminders(canonicalUserId);
    const now = this.gemini.getNow();
    if (pending.length === 0) {
      await msg.replyText(
        `⏰ *${username}*, no tienes recordatorios pendientes.\nUsa \`.recordar cd\` o \`.recordar 15m mensaje\`.`,
      );
      return;
    }

    const lines = [
      `⏰ *Tus recordatorios pendientes (${pending.length}):*`,
      ...pending.map((r) => {
        const left = Math.max(1000, r.fireAt - now);
        return `  • *#${r.id}* (en *${formatDurationCompact(left)}*) — ${r.message}`;
      }),
      '',
      'Para cancelar uno: `.recordatorios borrar <id>`',
    ];
    await msg.replyText(lines.join('\n'));
  }

  private detectVideoPlatformFromUrl(rawUrl: string): VideoPlatform | null {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host.includes('tiktok.com')) return VideoPlatform.TikTok;
      if (host === 'x.com' || host.endsWith('.x.com') || host.includes('twitter.com') || host === 't.co') {
        return VideoPlatform.Twitter;
      }
      if (host.includes('youtube.com') || host === 'youtu.be') return VideoPlatform.YouTube;
      if (host.includes('instagram.com') || host === 'instagr.am') return VideoPlatform.Instagram;
      return null;
    } catch {
      return null;
    }
  }

  private async handleAutoCommand(msg: IncomingBotMessage, rawArgs: string): Promise<void> {
    if (!this.automation) {
      await msg.replyText('El sistema de bucles/automatizaciones no está activado en esta instancia.');
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

    if (!msg.isFromBotAccount && msg.directMediaKind !== 'none') {
      this.saveRecentSenderMedia(`${msg.chatId}:${canonicalUserId}`, msg.directMediaKind, msg.downloadDirectMedia);
    }
    const isAdmin = this.auth.isAdmin(msg.senderId, msg.isFromBotAccount, msg.senderAltId);
    const trimmed = rawArgs.trim();
    const resolveLabel = (uid: string): string =>
      this.gemini.getRegisteredUsername(uid) ?? formatUserIdLabel(uid);

    if (!trimmed || ['ls', 'list', 'lista', 'ver'].includes(trimmed.toLowerCase())) {
      const list = isAdmin
        ? this.automation.listUserAutomations({ chatId: msg.chatId })
        : this.automation.listUserAutomations({ chatId: msg.chatId, ownerUserId: canonicalUserId });
      const lines = [
        `🔁 *Bucles y automatizaciones activas (${list.length}):*`,
        ...(list.length > 0
          ? list.map((a) => `  • ${formatUserAutomationSummary(a, resolveLabel)}`)
          : ['  _(ninguno activo todavía)_']),
        '',
        '📌 *Ejemplos (o pídemelo hablando normal):*',
        '• `.auto tiradas [duración] [reclamar]` _(ej. `.auto tiradas 7d reclamar`)_',
        '• `.auto cd [duración]` _(te avisa cada vez que vuelva tu `.r` o `.c`)_',
        '• `.auto cada <intervalo> [duración] <mensaje>` _(ej. `.auto cada 2h tomar agua`)_',
        '• `.auto cmd r 2m remind_cd all` _(2 min tras cada `.r` te recuerda el CD)_',
        '• `.auto cmd c 0 run_command inv` _(tras cada `.c` te muestra tu `.inv`)_',
        '• `.auto parar` _(cancela todas tus automatizaciones en este chat)_',
        '• `.auto borrar <id>`',
      ];
      await msg.replyText(lines.join('\n'));
      return;
    }

    const tokens = trimmed.split(/\s+/);
    const sub = (tokens[0] ?? '').toLowerCase();

    if (['parar', 'stop', 'cancelar'].includes(sub)) {
      const count = this.automation.clearUserAutomations(canonicalUserId, msg.chatId);
      await msg.replyText(
        count > 0
          ? `🛑 Desactivé tus *${count}* automatización(es) / auto-tiradas en este chat.`
          : 'No tenías ninguna automatización o auto-tirada activa aquí.',
      );
      return;
    }

    if (['tiradas', 'roll', 'rolls', 'auto_roll'].includes(sub)) {
      const rest = tokens.slice(1);
      const claimBest = rest.some((t) =>
        ['reclamar', 'claim', 'si', 'sí', 'true'].includes(t.toLowerCase()),
      );
      const durationToken =
        rest.find((t) => !['reclamar', 'claim', 'si', 'sí', 'true'].includes(t.toLowerCase())) ??
        '7d';
      await this.handleStartAutoRollLoop(msg, durationToken, claimBest);
      return;
    }

    if (['cd', 'cooldown'].includes(sub)) {
      const durationToken = tokens[1] ?? 'siempre';
      await this.handleStartAutoCdWatcher(msg, durationToken);
      return;
    }

    if (['cada', 'periodico', 'periodic'].includes(sub)) {
      const intervalToken = tokens[1] ?? '';
      if (!intervalToken || tokens.length < 3) {
        await msg.replyText(
          'Formato: `.auto cada <intervalo> [duración] <mensaje>`\nEjemplo: `.auto cada 2h tomar agua` o `.auto cada 30m 1d revisar cartas`.',
        );
        return;
      }
      const secondToken = tokens[2] ?? '';
      const secondLower = secondToken.toLowerCase();
      const isForeverToken = ['siempre', 'forever', 'infinito', 'permanente'].includes(secondLower);
      const isDurationToken = isForeverToken || parseFlexibleDurationMs(secondToken) !== null;
      const hasMessageAfterDuration = tokens.length >= 4;
      const durationToken = isDurationToken && hasMessageAfterDuration ? secondToken : 'siempre';
      const message = (isDurationToken && hasMessageAfterDuration ? tokens.slice(3) : tokens.slice(2))
        .join(' ')
        .trim();
      if (!message) {
        await msg.replyText(
          'Indica el mensaje del recordatorio repetitivo. Ej: `.auto cada 2h tomar agua`.',
        );
        return;
      }
      await this.handleStartAutoPeriodic(msg, intervalToken, durationToken, message);
      return;
    }

    if (['borrar', 'del', 'delete', 'quitar', 'rm'].includes(sub)) {
      const id = Number.parseInt(tokens[1] ?? '', 10);
      if (!Number.isInteger(id) || id <= 0) {
        await msg.replyText('Indica el ID del bucle a borrar. Ej: `.auto borrar 1`');
        return;
      }
      const deleted = this.automation.deleteUserAutomation(id, isAdmin ? undefined : canonicalUserId);
      await msg.replyText(
        deleted
          ? `🗑️ Bucle automático *#${id}* eliminado.`
          : `No encontré ningún bucle tuyo con ID *#${id}*.`,
      );
      return;
    }

    const scopeChatId = msg.isGroup ? msg.chatId : msg.chatId;

    // `.auto cmd <comando> <delay|0> <remind_cd|remind_custom|run_command|reply_text> [payload] [todos]`
    if (['cmd', 'comando', 'on_command'].includes(sub)) {
      const cmdRaw = (tokens[1] ?? '').replace(/^\.+/, '').toLowerCase();
      const delayToken = (tokens[2] ?? '0').trim();
      const delayMs = delayToken === '0' ? 0 : (parseFlexibleDurationMs(delayToken) ?? 0);
      const effectRaw = (tokens[3] ?? '').toLowerCase();
      if (
        !cmdRaw ||
        !['remind_cd', 'remind_custom', 'run_command', 'reply_text'].includes(effectRaw)
      ) {
        await msg.replyText(
          'Formato: `.auto cmd <comando> <delay|0> <remind_cd|remind_custom|run_command|reply_text> [texto]`\nEj: `.auto cmd r 2m remind_cd all`',
        );
        return;
      }

      const restTokens = tokens.slice(4);
      let targetUserId = canonicalUserId;
      if (
        isAdmin &&
        restTokens.length > 0 &&
        ['todos', 'all', '*'].includes((restTokens.at(-1) ?? '').toLowerCase())
      ) {
        targetUserId = '*';
        restTokens.pop();
      }
      const payload = restTokens.join(' ').trim() || (effectRaw === 'remind_cd' ? 'all' : '');

      const created = this.automation.addUserAutomation({
        chatId: scopeChatId,
        ownerUserId: canonicalUserId,
        targetUserId,
        triggerType: 'on_command',
        triggerValue: cmdRaw,
        delayMs,
        effectType: effectRaw as 'remind_cd' | 'remind_custom' | 'run_command' | 'reply_text',
        effectPayload: payload,
        isAdminCreator: isAdmin,
      });

      if (!created.ok) {
        await msg.replyText(
          created.reason === 'limit_reached'
            ? '⚠️ Ya tienes 8 bucles activos. Borra alguno con `.auto borrar <id>`.'
            : '⚠️ No pude guardar ese bucle; revisa los parámetros (para `run_command` usa `cd`, `inv`, `status` o `help`).',
        );
        return;
      }

      await msg.replyText(
        `✅ Bucle automático guardado:\n${formatUserAutomationSummary(created.automation, resolveLabel)}`,
      );
      return;
    }

    // `.auto palabra "<frase>" <delay|0> <effect> [payload] [todos]`
    if (['palabra', 'keyword', 'frase'].includes(sub)) {
      const rest = trimmed.slice(sub.length).trim();
      const quoted = /^"([^"]{2,80})"\s+([\s\S]+)$/.exec(rest);
      const keyword = quoted ? (quoted[1] ?? '').trim() : (tokens[1] ?? '').trim();
      const afterKw = quoted ? (quoted[2] ?? '').trim() : tokens.slice(2).join(' ').trim();
      const afterTokens = afterKw.split(/\s+/);
      const delayToken = (afterTokens[0] ?? '0').trim();
      const delayMs = delayToken === '0' ? 0 : (parseFlexibleDurationMs(delayToken) ?? 0);
      const effectRaw = (afterTokens[1] ?? '').toLowerCase();
      if (
        keyword.length < 2 ||
        !['remind_cd', 'remind_custom', 'run_command', 'reply_text'].includes(effectRaw)
      ) {
        await msg.replyText(
          'Formato: `.auto palabra "frase" <delay|0> <remind_cd|remind_custom|run_command|reply_text> [texto]`',
        );
        return;
      }
      const restTokens = afterTokens.slice(2);
      let targetUserId = canonicalUserId;
      if (
        isAdmin &&
        restTokens.length > 0 &&
        ['todos', 'all', '*'].includes((restTokens.at(-1) ?? '').toLowerCase())
      ) {
        targetUserId = '*';
        restTokens.pop();
      }
      const payload = restTokens.join(' ').trim();

      const created = this.automation.addUserAutomation({
        chatId: scopeChatId,
        ownerUserId: canonicalUserId,
        targetUserId,
        triggerType: 'on_keyword',
        triggerValue: keyword,
        delayMs,
        effectType: effectRaw as 'remind_cd' | 'remind_custom' | 'run_command' | 'reply_text',
        effectPayload: payload,
        isAdminCreator: isAdmin,
      });

      if (!created.ok) {
        await msg.replyText('⚠️ No pude guardar ese bucle (límite alcanzado o formato inválido).');
        return;
      }
      await msg.replyText(
        `✅ Bucle automático guardado:\n${formatUserAutomationSummary(created.automation, resolveLabel)}`,
      );
      return;
    }

    await msg.replyText('Usa `.autos` para ver tus bucles activos y ejemplos.');
  }

  private async runMatchingCommandAutomations(
    msg: IncomingBotMessage,
    canonicalUserId: string,
    commandName: string,
  ): Promise<void> {
    if (!this.automation) return;
    const matches = this.automation.findMatchingCommandAutomations(
      msg.chatId,
      canonicalUserId,
      commandName,
    );
    for (const auto of matches) {
      await this.executeUserAutomation(msg, canonicalUserId, auto);
    }
  }

  private async runMatchingKeywordAutomations(
    msg: IncomingBotMessage,
    canonicalUserId: string,
    text: string,
  ): Promise<void> {
    if (!this.automation) return;
    const matches = this.automation.findMatchingKeywordAutomations(
      msg.chatId,
      canonicalUserId,
      text,
    );
    for (const auto of matches) {
      await this.executeUserAutomation(msg, canonicalUserId, auto);
    }
  }

  private async executeUserAutomation(
    msg: IncomingBotMessage,
    canonicalUserId: string,
    auto: import('../db/database.ts').UserAutomationRecord,
  ): Promise<void> {
    if (!this.automation) return;
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const userJid = msg.senderId.includes('@') ? msg.senderId : `${canonicalUserId}@s.whatsapp.net`;

    try {
      switch (auto.effectType) {
        case 'remind_cd': {
          let delayMs = auto.delayMs;
          let message = 'revisa tu cooldown de cartas (`.cd` / `.r` / `.c`).';
          if (this.gacha && msg.isGroup) {
            const cd = this.gacha.getCooldownStatus(msg.chatId, canonicalUserId);
            if (delayMs <= 0) {
              const candidates = [cd.rollResetInMs, cd.claimRetryAfterMs].filter((ms) => ms > 0);
              delayMs = candidates.length > 0 ? Math.min(...candidates) : 0;
              message = 'ya se reinició tu cooldown de cartas (`.r` / `.c` listo).';
            } else {
              const remainingRoll = cd.rollResetInMs > delayMs
                ? formatDurationCompact(cd.rollResetInMs - delayMs)
                : 'listo';
              message = `aviso automático (tras \`.${auto.triggerValue}\`): tu CD de tiradas estará en *${remainingRoll}* (usa \`.cd\` para revisar).`;
            }
          }
          if (delayMs >= 15_000) {
            this.automation.scheduleReminder({
              chatId: msg.chatId,
              userId: canonicalUserId,
              userJid,
              username,
              kind: 'cd_any',
              message,
              delayMs,
            });
          }
          return;
        }
        case 'remind_custom': {
          const delayMs = Math.max(15_000, auto.delayMs || 60_000);
          this.automation.scheduleReminder({
            chatId: msg.chatId,
            userId: canonicalUserId,
            userJid,
            username,
            kind: 'custom',
            message: auto.effectPayload,
            delayMs,
          });
          return;
        }
        case 'run_command': {
          const cmd = auto.effectPayload;
          if (cmd === 'cd') await this.dispatchCommand(msg, CommandName.Cooldown, '', true);
          else if (cmd === 'inv') await this.dispatchCommand(msg, CommandName.Inventory, '', true);
          else if (cmd === 'status') await this.dispatchCommand(msg, CommandName.Status, '', true);
          else if (cmd === 'help') await this.dispatchCommand(msg, CommandName.Help, '', true);
          return;
        }
        case 'reply_text': {
          await msg.replyText(auto.effectPayload);
          return;
        }
      }
    } catch (err) {
      this.logger.warn(
        { autoId: auto.id, err: err instanceof Error ? err.message : 'unknown' },
        'Non-fatal error executing user automation',
      );
    }
  }

  private resolveActiveDropMessageIdForUser(
    msg: IncomingBotMessage,
    rawTarget?: string,
  ): string | null {
    if (!this.gacha) return null;
    if (msg.quotedMessageId) return msg.quotedMessageId;

    const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const drops = this.gacha.listActiveDropsInChat(msg.chatId, canonical);
    if (drops.length === 0) return null;

    const target = (rawTarget ?? '').replace(/^#/, '').trim();
    if (!target) {
      return (drops.find((d) => !d.isProtectedForClaimer) ?? drops[0])?.messageId ?? null;
    }

    if (/^\d{1,2}$/.test(target)) {
      const idx = Number.parseInt(target, 10) - 1;
      if (idx >= 0 && idx < drops.length) {
        return drops[idx]!.messageId;
      }
    }

    const needle = target
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const byName = drops.find((d) =>
      d.card.name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .includes(needle),
    );
    if (byName) return byName.messageId;

    return (drops.find((d) => !d.isProtectedForClaimer) ?? drops[0])?.messageId ?? null;
  }

  private resolveUserCardSlot(
    chatId: string,
    userId: string,
    senderAltId: string | undefined,
    rawTarget: string,
  ): number | null {
    if (!this.gacha) return null;
    const clean = rawTarget.replace(/^#/, '').trim();
    if (!clean) return null;

    const inv = this.gacha.getInventory(chatId, normalizeCanonicalUserId(userId, senderAltId));
    if (/^\d{1,4}$/.test(clean)) {
      const slot = Number.parseInt(clean, 10);
      return slot >= 1 && slot <= inv.totalCards ? slot : null;
    }

    const needle = clean
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const found = inv.items.find((it) =>
      it.card.name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .includes(needle),
    );
    return found ? found.slot : null;
  }

  private parseAutomationDurationOrForever(raw: string): number {
    const clean = raw.trim().toLowerCase();
    if (!clean || ['0', 'siempre', 'forever', 'infinito', 'permanente'].includes(clean)) {
      return 0;
    }
    if (clean.includes('semana')) {
      const num = Number.parseInt(clean.replace(/[^\d]/g, ''), 10);
      const weeks = Number.isFinite(num) && num > 0 ? num : 1;
      return weeks * 7 * 24 * 60 * 60 * 1000;
    }
    return parseFlexibleDurationMs(clean) ?? 7 * 24 * 60 * 60 * 1000;
  }

  private async handleStartAutoRollLoop(
    msg: IncomingBotMessage,
    rawDuration: string,
    claimBest: boolean,
  ): Promise<void> {
    if (!this.automation || !this.gacha) return;
    if (!msg.isGroup) {
      await msg.replyText('🃏 Las auto-tiradas de cartas solo funcionan dentro de grupos.');
      return;
    }

    const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const userJid = msg.senderId.includes('@') ? msg.senderId : `${canonical}@s.whatsapp.net`;
    const durationMs = this.parseAutomationDurationOrForever(rawDuration);

    const created = this.automation.addUserAutomation({
      chatId: msg.chatId,
      ownerUserId: canonical,
      targetUserId: canonical,
      userJid,
      username,
      triggerType: 'auto_roll',
      triggerValue: 'auto_roll',
      delayMs: 0,
      effectType: 'roll_cards',
      effectPayload: claimBest ? 'claim' : 'roll_only',
      durationMs,
      initialLastRunAt: 0,
    });

    if (!created.ok) {
      await msg.replyText('⚠️ No pude activar las auto-tiradas (límite de automatizaciones alcanzado).');
      return;
    }

    const durLabel = durationMs > 0 ? `por *${formatDurationCompact(durationMs)}*` : '*de forma permanente*';
    const modeLabel = claimBest
      ? 'tiraré tus 3 cartas y te reclamaré la mejor'
      : 'tiraré tus 3 cartas';
    await msg.replyText(
      `🤖🎲 Listo *${username}*: ${modeLabel} automáticamente cada vez que tu CD esté listo y te notificaré aquí ${durLabel} (ID *#${created.automation.id}*, cancélalo cuando quieras diciéndome *"detén mis auto tiradas"*).`,
    );

    // Run immediately if user's rolls are already ready right now!
    await this.automation.tickReminders();
  }

  private async handleStartAutoCdWatcher(
    msg: IncomingBotMessage,
    rawDuration: string,
  ): Promise<void> {
    if (!this.automation || !this.gacha) return;
    if (!msg.isGroup) {
      await msg.replyText('🃏 El auto-aviso de cooldown de cartas solo aplica dentro de grupos.');
      return;
    }

    const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const userJid = msg.senderId.includes('@') ? msg.senderId : `${canonical}@s.whatsapp.net`;
    const durationMs = this.parseAutomationDurationOrForever(rawDuration);
    const now = this.gemini.getNow();

    const created = this.automation.addUserAutomation({
      chatId: msg.chatId,
      ownerUserId: canonical,
      targetUserId: canonical,
      userJid,
      username,
      triggerType: 'cd_watcher',
      triggerValue: 'cd_watcher',
      delayMs: 0,
      effectType: 'watch_cd',
      effectPayload: 'all',
      durationMs,
      initialLastRunAt: now,
    });

    if (!created.ok) {
      await msg.replyText('⚠️ No pude activar el auto-recordatorio de CD (límite alcanzado).');
      return;
    }

    const durLabel = durationMs > 0 ? `por *${formatDurationCompact(durationMs)}*` : '*siempre*';
    await msg.replyText(
      `⏰🔁 Listo *${username}*: te avisaré automáticamente aquí ${durLabel} cada vez que tu cooldown de \`.r\` o \`.c\` vuelva a estar listo (ID *#${created.automation.id}*).`,
    );
  }

  private async handleStartAutoPeriodic(
    msg: IncomingBotMessage,
    rawInterval: string,
    rawDuration: string,
    message: string,
  ): Promise<void> {
    if (!this.automation) return;
    const intervalMs = parseFlexibleDurationMs(rawInterval);
    if (!intervalMs || intervalMs < 60_000) {
      await msg.replyText('⚠️ El intervalo repetitivo debe ser de al menos *1 minuto* (ej. `15m`, `2h`, `1d`).');
      return;
    }

    const canonical = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const userJid = msg.senderId.includes('@') ? msg.senderId : `${canonical}@s.whatsapp.net`;
    const durationMs = this.parseAutomationDurationOrForever(rawDuration);
    const now = this.gemini.getNow();

    const created = this.automation.addUserAutomation({
      chatId: msg.chatId,
      ownerUserId: canonical,
      targetUserId: canonical,
      userJid,
      username,
      triggerType: 'periodic',
      triggerValue: 'periodic',
      delayMs: intervalMs,
      effectType: 'remind_custom',
      effectPayload: message,
      durationMs,
      initialLastRunAt: now,
    });

    if (!created.ok) {
      await msg.replyText('⚠️ No pude crear el recordatorio repetitivo (límite alcanzado).');
      return;
    }

    await msg.replyText(
      `🔁 Listo *${username}*: te recordaré cada *${formatDurationCompact(intervalMs)}* — *"${created.automation.effectPayload}"* (ID *#${created.automation.id}*).`,
    );
  }

  private async handleError(msg: IncomingBotMessage, err: unknown): Promise<void> {
    if (err instanceof AppError) {
      this.logger.warn({ code: err.code, chatId: msg.chatId }, err.message);
      await msg.replyText(err.userMessage);
      return;
    }

    this.logger.error(
      { chatId: msg.chatId, err: err instanceof Error ? err.message : 'unknown' },
      'Unexpected error handling WhatsApp message',
    );
    await msg.replyText('Uy, algo salió mal procesando eso 😅 Intenta de nuevo en un ratito.');
  }
}
