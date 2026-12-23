import type { Logger } from 'pino';
import type { BinaryStatus } from '../config/config.ts';
import { normalizeCanonicalUserId } from '../db/database.ts';
import type { AuthService } from '../security/auth-service.ts';
import { extractUrlFromArgs, VideoPlatform } from '../security/url-validator.ts';
import {
  formatDurationCompact,
  GACHA_MAX_ROLLS,
  getRarityInfo,
  parseRarityFilter,
  type GachaService,
} from '../services/gacha-service.ts';
import type { GeminiChatService } from '../services/gemini-service.ts';
import { MEI_MESSAGES } from '../services/mei-persona.ts';
import type { StickerService } from '../services/sticker-service.ts';
import type { VideoDownloaderService } from '../services/video-downloader.ts';
import { SlidingWindowLimiter } from '../utils/concurrency.ts';
import { AppError } from '../utils/errors.ts';
import { CommandName, parseCommand } from './command-parser.ts';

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
  text: string;
  directMediaKind: IncomingMediaSlot;
  quotedMediaKind: IncomingMediaSlot;
  downloadDirectMedia: () => Promise<Buffer | null>;
  downloadQuotedMedia: () => Promise<Buffer | null>;
  getProfilePicture: (target: 'bot' | 'sender') => Promise<Buffer | null>;
  getGroupName: (groupId: string) => Promise<string | null>;
  resolveGroupParticipantPhone?: (groupId: string, jid: string) => Promise<string | null>;
  leaveGroup: (groupId: string) => Promise<void>;
  sendMessageToChat: (chatId: string, text: string) => Promise<void>;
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
  logger: Logger;
  startedAt: number;
  getBinariesStatus: () => BinaryStatus;
}

interface PendingSoundStickerPart {
  kind: 'visual' | 'audio';
  buffer: Buffer;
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
  private readonly logger: Logger;
  private readonly startedAt: number;
  private readonly getBinariesStatus: () => BinaryStatus;

  // Per-sender rate limiters (defense against spam / quota exhaustion)
  private readonly commandLimiter = new SlidingWindowLimiter(10, 60_000);
  private readonly heavyLimiter = new SlidingWindowLimiter(4, 60_000);

  // Short-lived in-memory staging for 2-step `.sa` (image/sticker + voice note/audio)
  private readonly pendingSoundParts = new Map<string, PendingSoundStickerPart>();

  constructor(options: MessageRouterOptions) {
    this.auth = options.auth;
    this.gemini = options.gemini;
    this.stickers = options.stickers;
    this.videos = options.videos;
    this.gacha = options.gacha;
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

    // 1) `.admin`, `.ls`, `.iaoff`, `.iaon` are allowed for verified admins from ANY chat (even before `.start`)
    if (
      command?.name === CommandName.Admin ||
      command?.name === CommandName.Ls ||
      command?.name === CommandName.IaOff ||
      command?.name === CommandName.IaOn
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

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);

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

        await this.dispatchCommand(msg, command.name, command.args);
        return;
      }

      // 4) Ambient group memory + AI conversation routing
      const trimmed = msg.text.trim();
      if (!trimmed) {
        return;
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
      const target = this.resolveRegisteredUserTarget(msg, targetArg);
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

    if (['ban30', 'ban30m', 'banuser', 'tempban', 'mute'].includes(sub)) {
      const target = this.resolveRegisteredUserTarget(msg, targetArg);
      if (!target) {
        await msg.replyText(
          'Indica a que usuario banear 30 min: `.admin ban30 <nº | username | telefono>` (usa `.ls` para ver la lista).',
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

      this.gemini.banUserTemporarily(target.userId, TEMP_BAN_DURATION_MS, msg.senderId);
      if (/^\d{7,15}$/.test(target.userId)) {
        this.gemini.endChat(`${target.userId}@s.whatsapp.net`);
      }
      await msg.replyText(
        `Listo, *${target.label}* (${formatUserIdLabel(target.userId)}) quedo baneado del bot por *30 minutos*.`,
      );
      return;
    }

    if (['unbanuser', 'desbanear', 'unban30', 'unmute'].includes(sub)) {
      const target = this.resolveRegisteredUserTarget(msg, targetArg);
      if (!target) {
        await msg.replyText(
          'Indica a que usuario desbanear: `.admin unbanuser <nº | username | telefono>`.',
        );
        return;
      }

      const removed = this.gemini.unbanUser(target.userId);
      if (!removed) {
        await msg.replyText(`*${target.label}* no tenia baneo temporal activo.`);
        return;
      }
      await msg.replyText(
        `Listo, quite el baneo temporal de *${target.label}* (${formatUserIdLabel(target.userId)}).`,
      );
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

    if (['quitar', 'ban', 'block', 'revoke', 'eliminar', 'remove'].includes(sub)) {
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

  private resolveRegisteredUserTarget(
    msg: IncomingBotMessage,
    targetArg: string,
  ): { userId: string; label: string } | null {
    const users = this.gemini.listRegisteredUsers();
    const trimmed = targetArg.trim();

    // 1) Explicit numeric index from `.ls` list (1..N)
    if (/^\d{1,4}$/.test(trimmed)) {
      const idx = Number.parseInt(trimmed, 10) - 1;
      const found = users[idx];
      if (found) {
        return { userId: found.userId, label: found.username };
      }
    }

    // 2) Registered username (case-insensitive)
    if (trimmed && !trimmed.includes('@') && !/^\+?\d{7,15}$/.test(trimmed)) {
      const byName = this.gemini.findUserByUsername(trimmed);
      if (byName) {
        return { userId: byName.userId, label: byName.username };
      }
    }

    // 3) Mentioned user (excluding bot itself)
    const botSet = new Set(msg.botMentionTokens);
    const nonBotMention = msg.mentionedJids.find((j) => {
      const u = (j.split(':')[0] ?? j).split('@')[0] ?? j;
      return !botSet.has(u);
    });
    if (nonBotMention) {
      const canonical = normalizeCanonicalUserId(nonBotMention);
      const registered = this.gemini.getRegisteredUsername(canonical);
      return { userId: canonical, label: registered ?? formatUserIdLabel(canonical) };
    }

    // 4) Direct phone number (7-15 digits)
    const digits = trimmed.replace(/[^\d]/g, '');
    if (digits.length >= 7 && digits.length <= 15) {
      const registered = this.gemini.getRegisteredUsername(digits);
      return { userId: digits, label: registered ?? `+${digits}` };
    }

    // 5) Replied message sender
    if (!trimmed && msg.quotedSenderId) {
      const canonical = normalizeCanonicalUserId(msg.quotedSenderId);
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
      '• `.admin ban30 <nº | username | teléfono>` — Banea del bot por *30 minutos*.',
      '• `.admin unbanuser <nº | username | teléfono>` — Quita el baneo temporal antes de tiempo.',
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
      '• `.ls` (o `.admin ls`) — Lista usuarios registrados para borrar su user o banear 30 min.',
      '• `.admin borraruser <nº | username | teléfono>` — Borra un user registrado.',
      '• `.admin ban30 <nº | username | teléfono>` — Banea a un usuario del bot por 30 minutos.',
      '• `.iaoff` / `.iaon` — Detiene o reactiva la IA en todos los chats y grupos.',
      '• `.admin quitar <nº | teléfono | @mención>` — Quita permisos y bloquea `.start` (si es grupo, Mei se sale sola).',
      '• `.admin permitir <B# | teléfono>` — Devuelve el permiso de usar `.start`.',
      '• `.admin add <teléfono | @mención>` — Da admin a otra persona *(solo admin principal)*.',
      '• `.admin quitaradmin <teléfono | @mención>` — Quita admin *(solo admin principal)*.',
    ].join('\n');
  }

  private async dispatchCommand(
    msg: IncomingBotMessage,
    name: CommandName,
    args: string,
  ): Promise<void> {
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
        return;

      case CommandName.StickerAudio:
        await this.handleSoundStickerCommand(msg);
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
        return;

      case CommandName.Twitter:
        await this.handleVideoCommand(msg, args, VideoPlatform.Twitter);
        return;

      case CommandName.YouTube:
        await this.handleVideoCommand(msg, args, VideoPlatform.YouTube);
        return;

      case CommandName.Instagram:
        await this.handleVideoCommand(msg, args, VideoPlatform.Instagram);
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
        return;

      case CommandName.Claim:
        await this.handleGachaClaimCommand(msg);
        return;

      case CommandName.Cooldown:
        await this.handleGachaCooldownCommand(msg);
        return;

      case CommandName.Inventory:
        await this.handleGachaInventoryCommand(msg, args);
        return;

      case CommandName.Card:
        await this.handleGachaCardCommand(msg, args);
        return;

      case CommandName.Sell:
        await this.handleGachaSellCommand(msg, args);
        return;

      case CommandName.BuyCard:
        await this.handleGachaBuyCardCommand(msg);
        return;

      case CommandName.Trade:
        await this.handleGachaTradeCommand(msg, args);
        return;

      case CommandName.AcceptTrade:
        await this.handleGachaAcceptTradeCommand(msg);
        return;

      case CommandName.Start:
      case CommandName.Admin:
      case CommandName.Ls:
      case CommandName.IaOff:
      case CommandName.IaOn:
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

    const useDirect = msg.directMediaKind === 'image' || msg.directMediaKind === 'video';
    const useQuoted = !useDirect && (msg.quotedMediaKind === 'image' || msg.quotedMediaKind === 'video');

    if (!useDirect && !useQuoted) {
      await msg.replyText(
        '🎨 Mándame o responde a una *foto, GIF o video* con `.s` y te hago el sticker 1:1 ✨',
      );
      return;
    }

    await msg.sendTyping(true);
    try {
      const mediaBuf = useDirect ? await msg.downloadDirectMedia() : await msg.downloadQuotedMedia();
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

  private async runGeminiTurn(msg: IncomingBotMessage, prompt: string): Promise<void> {
    if (!this.gemini.isGlobalAiEnabled()) {
      return;
    }
    await msg.sendTyping(true);
    try {
      const reply = await this.gemini.sendMessage(msg.chatId, prompt, {
        userId: msg.senderId,
        senderAltId: msg.senderAltId,
        pushName: msg.senderPushName,
        isGroup: msg.isGroup,
      });
      await msg.replyText(reply);
    } finally {
      await msg.sendTyping(false);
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
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    await msg.sendTyping(true);
    try {
      const outcome = await this.gacha.rollCard(msg.chatId, canonicalUserId);
      if (outcome.status === 'no_rolls') {
        await msg.replyText(
          `🎲 *${username}*, ya gastaste tus *${GACHA_MAX_ROLLS} tiradas* en este grupo. Recargan en *${formatDurationCompact(outcome.nextResetInMs)}* (usa \`.cd\` para consultar).`,
        );
        return;
      }

      const rarity = getRarityInfo(outcome.card.rarity);
      const favsFormatted = outcome.card.favorites.toLocaleString('en-US');
      const valueFormatted = outcome.card.value.toLocaleString('en-US');

      const lines = [
        `✨ *${outcome.card.name}*`,
        ...(outcome.card.animeTitle ? [`📺 *Obra:* ${outcome.card.animeTitle}`] : []),
        `${rarity.emoji} *Rareza:* ${rarity.label}`,
        `❤️ *Favoritos:* ${favsFormatted}`,
        `🪙 *Valor:* ${valueFormatted} monedas`,
        '',
        `Responde a esta foto con \`.c\` para reclamarla (15s de protección para *${username}*, expira en 2 min).`,
        `🎲 Tiradas restantes: *${outcome.rollsLeft}/${GACHA_MAX_ROLLS}* · Recarga en ${formatDurationCompact(outcome.nextResetInMs)}`,
      ];

      const sentMsgId = await msg.replyImage(outcome.imageBuffer, lines.join('\n'));
      if (typeof sentMsgId === 'string' && sentMsgId.length > 0) {
        this.gacha.registerActiveDrop({
          messageId: sentMsgId,
          chatId: msg.chatId,
          card: outcome.card,
          rollerPhone: canonicalUserId,
        });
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
        await msg.replyText('⏱️ Demasiado tarde, esa carta expiró tras 2 minutos sin reclamarse.');
        return;
      case 'already_claimed':
      case 'already_owned_in_group':
        await msg.replyText('😅 Te ganaron: esa carta ya pertenece a alguien en este grupo (no se repiten).');
        return;
      case 'roller_protected':
        await msg.replyText(
          `🛡️ Espera *${outcome.retryAfterSeconds}s*: durante los primeros 15 segundos solo quien usó \`.r\` puede reclamarla.`,
        );
        return;
      case 'cooldown':
        await msg.replyText(
          `⏳ *${username}*, solo puedes reclamar *1 carta cada 15 minutos*. Te faltan *${formatDurationCompact(outcome.retryAfterMs)}* (usa \`.cd\` para ver tus tiempos).`,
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
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const cd = this.gacha.getCooldownStatus(msg.chatId, canonicalUserId);

    const rollLine =
      cd.rollsLeft === cd.maxRolls
        ? `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — *Listo ✅*`
        : cd.rollsLeft > 0
          ? `🎲 *Tiradas (\`.r\`):* ${cd.rollsLeft}/${cd.maxRolls} — Recarga completa en *${formatDurationCompact(cd.rollResetInMs)}*`
          : `🎲 *Tiradas (\`.r\`):* 0/${cd.maxRolls} — Recarga en *${formatDurationCompact(cd.rollResetInMs)}*`;

    const claimLine = cd.claimReady
      ? '🃏 *Reclamar (`.c`):* *Listo para reclamar ✅*'
      : `🃏 *Reclamar (\`.c\`):* En enfriamiento — Faltan *${formatDurationCompact(cd.claimRetryAfterMs)}*`;

    await msg.replyText(
      [
        `⏱️ *Enfriamiento de ${username} (este grupo)*`,
        rollLine,
        claimLine,
        `🪙 *Monedas aquí:* ${cd.coins.toLocaleString('en-US')}`,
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

    const filterArg = rawArgs.trim();
    const rarityFilter = filterArg ? parseRarityFilter(filterArg) : null;
    if (filterArg && !rarityFilter) {
      await msg.replyText(
        'Rareza no válida. Usa: `comun`, `raro`, `epico`, `legendario` o `mitico` (ej. `.inv legendario`).',
      );
      return;
    }

    const canonicalUserId = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const inv = this.gacha.getInventory(msg.chatId, canonicalUserId, rarityFilter ?? undefined);

    const header = [
      `🎒 *Colección de ${username} (este grupo)*`,
      `🃏 *Cartas:* ${inv.totalCards} · 🪙 *Monedas:* ${inv.coins.toLocaleString('en-US')}`,
    ];
    if (rarityFilter) {
      const info = getRarityInfo(rarityFilter);
      header.push(`🔎 *Filtro:* ${info.emoji} ${info.label} (${inv.items.length})`);
    }

    if (inv.items.length === 0) {
      header.push(
        '',
        rarityFilter
          ? 'No tienes cartas de esa rareza en este grupo todavía.'
          : 'Todavía no tienes cartas en este grupo. Usa `.r` para tirar y `.c` respondiendo a la carta para reclamarla.',
      );
      await msg.replyText(header.join('\n'));
      return;
    }

    const MAX_DISPLAY = 45;
    const shown = inv.items.slice(0, MAX_DISPLAY);
    const cardLines = shown.map(({ slot, card }) => {
      const rarity = getRarityInfo(card.rarity);
      return `*${slot}.* ${rarity.emoji} *${card.name}* — ${card.value.toLocaleString('en-US')} 🪙 (${card.favorites.toLocaleString('en-US')} ❤️)`;
    });

    if (inv.items.length > MAX_DISPLAY) {
      cardLines.push(
        `_…y ${inv.items.length - MAX_DISPLAY} carta(s) más. Filtra con \`.inv <rareza>\`._`,
      );
    }

    await msg.replyText(
      [
        ...header,
        '',
        ...cardLines,
        '',
        'Usa `.card <nº>` para ver la foto o `.vender <nº>` para venderla.',
      ].join('\n'),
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
    const username = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';

    await msg.sendTyping(true);
    try {
      const found = await this.gacha.getCardForDisplay(msg.chatId, canonicalUserId, slotNumber);
      if (!found) {
        await msg.replyText(`No encontré la carta *#${slotNumber}* en tu inventario de este grupo (\`.inv\`).`);
        return;
      }

      const rarity = getRarityInfo(found.card.rarity);
      const caption = [
        `🃏 *Carta #${found.slot} — ${found.card.name}*`,
        ...(found.card.animeTitle ? [`📺 *Obra:* ${found.card.animeTitle}`] : []),
        `${rarity.emoji} *Rareza:* ${rarity.label}`,
        `❤️ *Favoritos:* ${found.card.favorites.toLocaleString('en-US')}`,
        `🪙 *Valor:* ${found.card.value.toLocaleString('en-US')} monedas`,
        `👤 *Colección de:* ${username}`,
      ].join('\n');

      await msg.replyImage(found.imageBuffer, caption);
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

    if (!this.gemini.isUserRegistered(buyerPhone)) {
      await msg.replyText('Ese jugador todavía no está registrado con `.user`.');
      return;
    }

    const sellerPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const sellerName = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const buyerName = this.gemini.getRegisteredUsername(buyerPhone) ?? 'Usuario';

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
          `⚠️ Ese precio es demasiado alto: no puede triplicar el valor base de la carta (*${outcome.baseValue.toLocaleString('en-US')} 🪙*).\nMáximo permitido: *${outcome.maxPrice.toLocaleString('en-US')} monedas* (< 3x).`,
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

    if (!this.gemini.isUserRegistered(targetPhone)) {
      await msg.replyText('Esa persona todavía no está registrada con `.user`.');
      return;
    }

    const proposerPhone = normalizeCanonicalUserId(msg.senderId, msg.senderAltId);
    const proposerName = this.gemini.getRegisteredUsername(msg.senderId, msg.senderAltId) ?? 'Usuario';
    const targetName = this.gemini.getRegisteredUsername(targetPhone) ?? 'Usuario';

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
      [
        '🤝 *Propuesta de intercambio*',
        `• *${proposerName}* ofrece: ${rA.emoji} *${outcome.trade.proposerCard.name}* (#${proposerSlot})`,
        `• *${targetName}* entrega: ${rB.emoji} *${outcome.trade.targetCard.name}* (#${targetSlot})`,
        '',
        `*${targetName}*, manda \`.aceptar\` en los próximos *60 segundos* para confirmar.`,
      ].join('\n'),
      mentionJid ? [mentionJid] : undefined,
    );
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
    const mentionedJid = this.pickNonBotMentionJid(msg);
    if (mentionedJid) {
      if (msg.isGroup && msg.resolveGroupParticipantPhone) {
        const resolved = await msg.resolveGroupParticipantPhone(msg.chatId, mentionedJid);
        if (resolved) {
          return resolved;
        }
      }
      return normalizeCanonicalUserId(mentionedJid);
    }

    const cleanToken = targetToken.replace(/^@/, '').trim();
    if (!cleanToken) {
      return null;
    }

    const byUsername = this.gemini.findUserByUsername(cleanToken);
    if (byUsername) {
      return byUsername.userId;
    }

    const digits = cleanToken.replace(/[^\d]/g, '');
    if (digits.length >= 7 && digits.length <= 15) {
      return digits;
    }

    return null;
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
