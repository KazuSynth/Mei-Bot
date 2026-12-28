import { spawn } from 'node:child_process';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateWAMessageFromContent,
  isJidGroup,
  prepareWAMessageMedia,
  useMultiFileAuthState,
  type GroupParticipant,
  type proto,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import type { Logger } from 'pino';
import qrcode from 'qrcode-terminal';
import { validatePublicHttpsMediaUrl } from '../security/url-validator.ts';
import type { AutomationService } from '../services/automation-service.ts';
import type { MeiAutonomousPlayer } from '../services/mei-autonomous-player.ts';
import { detectMediaSignature } from '../services/sticker-service.ts';
import type {
  IncomingBotMessage,
  IncomingMediaSlot,
  MessageRouter,
  StickerSendOptions,
} from './message-router.ts';

export interface WhatsAppClientOptions {
  authDir: string;
  pairingPhone?: string;
  router: MessageRouter;
  autonomousPlayer?: MeiAutonomousPlayer;
  automation?: AutomationService;
  logger: Logger;
}

const MAX_PROFILE_PIC_BYTES = 5 * 1024 * 1024; // 5 MB safety cap
const PROFILE_PIC_TIMEOUT_MS = 10_000;
const BAILEYS_BUILT_IN_SOUND_LIMIT_SEC = 30;
const MAX_THUMB_BYTES = 32 * 1024;

/**
 * Converts static WebP buffers (e.g. Blue Archive / Wuthering Waves portraits) to JPEG
 * strictly in memory via ffmpeg pipes (zero disk I/O) so every WhatsApp Android/iOS client
 * displays card photos crisply without blank thumbnails.
 */
function ensureWhatsAppPhotoBuffer(imageBuf: Buffer): Promise<Buffer> {
  if (detectMediaSignature(imageBuf).ext !== 'webp') {
    return Promise.resolve(imageBuf);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Buffer): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    try {
      const child = spawn(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          'pipe:0',
          '-frames:v',
          '1',
          '-q:v',
          '3',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );

      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(imageBuf);
      }, 4000);

      child.stdout.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= 5 * 1024 * 1024) {
          chunks.push(chunk);
        }
      });

      child.on('error', () => {
        clearTimeout(timer);
        finish(imageBuf);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length > 0) {
          finish(Buffer.concat(chunks));
        } else {
          finish(imageBuf);
        }
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if ffmpeg exits early
      });
      child.stdin.end(imageBuf);
    } catch {
      finish(imageBuf);
    }
  });
}

/**
 * Generates a small JPEG thumbnail (base64) via system ffmpeg so Baileys skips its
 * optional sharp/jimp dependency (avoiding "No image processing library available" warnings
 * and keeping Termux ARM64 free of C++ native addons). Falls back to '' cleanly.
 */
function buildJpegThumbnailBase64(imageBuf: Buffer): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    try {
      const child = spawn(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          'pipe:0',
          '-vf',
          'scale=64:-1',
          '-frames:v',
          '1',
          '-q:v',
          '8',
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );

      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish('');
      }, 3000);

      child.stdout.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total <= MAX_THUMB_BYTES) {
          chunks.push(chunk);
        }
      });

      child.on('error', () => {
        clearTimeout(timer);
        finish('');
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length > 0) {
          finish(Buffer.concat(chunks).toString('base64'));
        } else {
          finish('');
        }
      });

      child.stdin.on('error', () => {
        // Ignore EPIPE if ffmpeg exits early
      });
      child.stdin.end(imageBuf);
    } catch {
      finish('');
    }
  });
}

function unwrapMessageContent(
  raw: proto.IMessage | null | undefined,
): proto.IMessage | null | undefined {
  let msg = raw;
  for (let i = 0; i < 4 && msg; i += 1) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
    } else if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
    } else if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
    } else if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return msg;
}

function extractText(msg: proto.IMessage | null | undefined): string {
  if (!msg) return '';
  return (
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    msg.documentMessage?.caption ??
    ''
  );
}

function classifyMessageMedia(msg: proto.IMessage | null | undefined): IncomingMediaSlot {
  if (!msg) return 'none';
  if (msg.videoMessage) return 'video';
  if (msg.imageMessage || msg.stickerMessage) return 'image';
  if (msg.audioMessage) return 'audio';
  return 'none';
}

function getContextInfo(msg: proto.IMessage | null | undefined): proto.IContextInfo | null | undefined {
  return (
    msg?.extendedTextMessage?.contextInfo ??
    msg?.imageMessage?.contextInfo ??
    msg?.videoMessage?.contextInfo ??
    msg?.audioMessage?.contextInfo ??
    msg?.stickerMessage?.contextInfo
  );
}

function normalizeJidUser(jid: string | null | undefined): string {
  if (!jid) return '';
  const withoutDevice = jid.split(':')[0] ?? jid;
  return withoutDevice.split('@')[0] ?? withoutDevice;
}

function extractParticipantInfo(entry: GroupParticipant | string): {
  jid: string;
  displayTag: string;
  candidatePfpJids: string[];
} {
  if (typeof entry === 'string') {
    const tag = normalizeJidUser(entry);
    return { jid: entry, displayTag: tag, candidatePfpJids: [entry] };
  }
  const jid = entry.id;
  const pn = entry.phoneNumber;
  const lid = entry.lid;
  const displayTag = normalizeJidUser(pn ?? jid);
  const candidates = [jid, pn, lid].filter((x): x is string => Boolean(x));
  return { jid, displayTag, candidatePfpJids: [...new Set(candidates)] };
}

export class WhatsAppBotClient {
  private readonly authDir: string;
  private readonly pairingPhone?: string;
  private readonly router: MessageRouter;
  private readonly autonomousPlayer?: MeiAutonomousPlayer;
  private readonly automation?: AutomationService;
  private readonly logger: Logger;

  private sock: WASocket | null = null;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pairingRequested = false;

  // Bounded ring set of message IDs sent by Mei-Bot to prevent self-reply loops
  private readonly sentMessageIds = new Set<string>();
  // Small ring map of recent sent WAMessages so Mei can natively quote her chosen card with `.c`
  private readonly sentMessagesById = new Map<string, WAMessage>();

  constructor(options: WhatsAppClientOptions) {
    this.authDir = options.authDir;
    this.pairingPhone = options.pairingPhone;
    this.router = options.router;
    this.autonomousPlayer = options.autonomousPlayer;
    this.automation = options.automation;
    this.logger = options.logger;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.autonomousPlayer?.stop();
    this.automation?.stop();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        this.sock.end(new Error('Graceful shutdown'));
      } catch {
        // ignore
      }
      this.sock = null;
    }
  }

  private trackSentId(id: string | null | undefined, rawMsg?: WAMessage | null): void {
    if (!id) return;
    this.sentMessageIds.add(id);
    if (this.sentMessageIds.size > 1000) {
      const first = this.sentMessageIds.values().next().value;
      if (first) {
        this.sentMessageIds.delete(first);
      }
    }
    if (rawMsg) {
      this.sentMessagesById.set(id, rawMsg);
      if (this.sentMessagesById.size > 100) {
        const oldest = this.sentMessagesById.keys().next().value;
        if (oldest) {
          this.sentMessagesById.delete(oldest);
        }
      }
    }
  }

  private getBotIdentifiers(sock: WASocket): string[] {
    const rawIds = [sock.user?.id, sock.user?.lid].filter((x): x is string => Boolean(x));
    const users = rawIds.map((id) => normalizeJidUser(id)).filter((u) => u.length > 0);
    return [...new Set(users)];
  }

  /**
   * Fetches the first available WhatsApp profile picture from a priority list of JIDs,
   * validating the image URL against anti-SSRF rules and checking image magic bytes.
   */
  private async fetchSafeProfilePicture(
    sock: WASocket,
    candidateJids: Array<string | null | undefined>,
  ): Promise<Buffer | null> {
    const uniqueJids = [...new Set(candidateJids.filter((j): j is string => Boolean(j)))];

    for (const jid of uniqueJids) {
      let url: string | undefined;
      try {
        url = await sock.profilePictureUrl(jid, 'image', PROFILE_PIC_TIMEOUT_MS);
      } catch {
        continue;
      }
      if (!url) continue;

      try {
        const safeUrl = await validatePublicHttpsMediaUrl(url);
        const res = await fetch(safeUrl, {
          redirect: 'error',
          signal: AbortSignal.timeout(PROFILE_PIC_TIMEOUT_MS),
        });
        if (!res.ok) continue;

        const arrayBuf = await res.arrayBuffer();
        if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > MAX_PROFILE_PIC_BYTES) {
          continue;
        }
        const buf = Buffer.from(arrayBuf);
        const sig = detectMediaSignature(buf);
        if (sig.kind === 'image') {
          return buf;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  /**
   * Sends a native WhatsApp Sound Sticker with audio duration between 31s and 60s
   * (bypassing Baileys's 30s client-side check while keeping WhatsApp's exact audioStickerMessage protobuf).
   */
  private async sendExtendedSoundSticker(
    sock: WASocket,
    chatId: string,
    webp: Buffer,
    sound: Buffer,
    isAnimated: boolean,
    durationSeconds: number,
    quoted: WAMessage,
    baileysLogger: Logger,
  ): Promise<string | null> {
    const mediaOpts = {
      upload: sock.waUploadToServer,
      logger: baileysLogger,
    };

    const [preparedSticker, preparedAudio] = await Promise.all([
      prepareWAMessageMedia({ sticker: webp, isAnimated }, mediaOpts),
      prepareWAMessageMedia(
        {
          audio: sound,
          mimetype: 'audio/ogg; codecs=opus',
          seconds: Math.min(60, Math.max(1, Math.ceil(durationSeconds))),
        },
        mediaOpts,
      ),
    ]);

    if (!preparedSticker.stickerMessage || !preparedAudio.audioMessage) {
      throw new Error('Failed to prepare sound sticker media payloads');
    }

    preparedSticker.stickerMessage.audioMessage = preparedAudio.audioMessage;

    const wrappedContent: proto.IMessage = {
      audioStickerMessage: {
        message: {
          stickerMessage: preparedSticker.stickerMessage,
        },
      },
    };

    const fullMsg = generateWAMessageFromContent(chatId, wrappedContent, {
      userJid: sock.user?.id ?? chatId,
      quoted,
    });

    if (!fullMsg.message || !fullMsg.key?.id) {
      throw new Error('Failed to generate audioStickerMessage envelope');
    }

    await sock.relayMessage(chatId, fullMsg.message, { messageId: fullMsg.key.id });
    return fullMsg.key.id;
  }

  private async connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      this.logger.warn('Could not fetch latest WhatsApp Web version; using Baileys default');
    }

    const baileysLogger = this.logger.child({ module: 'baileys' }, { level: 'error' });

    const sock = makeWASocket({
      version,
      auth: state,
      logger: baileysLogger,
      browser: Browsers.ubuntu('Mei-Bot'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });

    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    // Optional Pairing Code flow (ideal for Termux where scanning a QR on the same phone is awkward)
    if (this.pairingPhone && !state.creds.registered && !this.pairingRequested) {
      this.pairingRequested = true;
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(this.pairingPhone!);
          console.log('\n╔══════════════════════════════════════════════════╗');
          console.log(`║  📱 Código de vinculación WhatsApp: ${code.padEnd(12, ' ')} ║`);
          console.log('║  WhatsApp -> Dispositivos vinculados -> Número   ║');
          console.log('╚══════════════════════════════════════════════════╝\n');
        } catch (err) {
          this.logger.error(
            { err: err instanceof Error ? err.message : 'unknown' },
            'Failed to request WhatsApp pairing code; falling back to QR if available',
          );
        }
      }, 2500);
    }

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !this.pairingPhone) {
        console.log('\n📱 Escanea este código QR desde tu cuenta secundaria de WhatsApp:\n');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        this.reconnectAttempts = 0;
        this.logger.info({ user: sock.user?.id }, 'Mei-Bot connected to WhatsApp');
        console.log('\n✨ ¡Mei-Bot conectada a WhatsApp! Envía `.start` en el chat que quieras autorizar.\n');
        this.autonomousPlayer?.attachTransport({
          sendGroupText: async (targetChatId, body, quotedMessageId) => {
            const quotedMsg = quotedMessageId ? this.sentMessagesById.get(quotedMessageId) : undefined;
            const sent = await sock.sendMessage(
              targetChatId,
              { text: body },
              quotedMsg ? { quoted: quotedMsg } : undefined,
            );
            this.trackSentId(sent?.key?.id, sent);
          },
          sendGroupImage: async (targetChatId, image, caption) => {
            const safePhoto = await ensureWhatsAppPhotoBuffer(image);
            const jpegThumbnail = await buildJpegThumbnailBase64(safePhoto);
            const sent = await sock.sendMessage(targetChatId, {
              image: safePhoto,
              caption,
              jpegThumbnail,
            });
            const sentId = sent?.key?.id ?? null;
            this.trackSentId(sentId, sent);
            return sentId;
          },
        });
        this.autonomousPlayer?.start();
        this.automation?.attachTransport({
          sendReminderText: async (targetChatId, body, mentions) => {
            const sent = await sock.sendMessage(targetChatId, { text: body, mentions });
            this.trackSentId(sent?.key?.id, sent);
          },
          sendGroupImage: async (targetChatId, image, caption, mentions) => {
            const safePhoto = await ensureWhatsAppPhotoBuffer(image);
            const jpegThumbnail = await buildJpegThumbnailBase64(safePhoto);
            const sent = await sock.sendMessage(targetChatId, {
              image: safePhoto,
              caption,
              mentions,
              jpegThumbnail,
            });
            const sentId = sent?.key?.id ?? null;
            this.trackSentId(sentId, sent);
            return sentId;
          },
        });
        this.automation?.start();
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;

        if (this.stopped) {
          return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          this.logger.error('WhatsApp session logged out. Clear runtime/wa-auth and re-link.');
          console.error('\n❌ Sesión de WhatsApp cerrada. Borra runtime/wa-auth y vuelve a vincular.\n');
          return;
        }

        const delayMs = Math.min(30_000, 1500 * Math.pow(2, this.reconnectAttempts));
        this.reconnectAttempts += 1;
        const reason = lastDisconnect?.error instanceof Error ? lastDisconnect.error.message : 'unknown';
        this.logger.warn({ statusCode, reason, delayMs }, 'WhatsApp connection closed; scheduling reconnect');
        this.reconnectTimer = setTimeout(() => {
          void this.connect();
        }, delayMs);
      }
    });

    // Welcome & farewell messages with profile picture in authorized groups
    sock.ev.on('group-participants.update', async (event) => {
      if (event.action !== 'add' && event.action !== 'remove') {
        return;
      }
      if (!this.router.isChatAuthorized(event.id)) {
        return;
      }

      const botIds = new Set(this.getBotIdentifiers(sock));
      let groupName = 'este grupo';
      try {
        const meta = await sock.groupMetadata(event.id);
        if (meta.subject) {
          groupName = meta.subject;
        }
      } catch {
        // Fallback to generic group name
      }

      for (const participant of event.participants) {
        const info = extractParticipantInfo(participant);
        const participantUser = normalizeJidUser(info.jid);
        if (botIds.has(participantUser) || botIds.has(info.displayTag)) {
          continue;
        }

        await this.router.handleGroupParticipantEvent({
          groupId: event.id,
          groupName,
          action: event.action,
          participantJid: info.jid,
          participantDisplayTag: info.displayTag,
          getProfilePicture: () =>
            this.fetchSafeProfilePicture(sock, [
              ...info.candidatePfpJids,
              event.id,
              sock.user?.id,
            ]),
          sendText: async (text, mentions) => {
            const sent = await sock.sendMessage(event.id, { text, mentions });
            this.trackSentId(sent?.key?.id);
          },
          sendImage: async (image, caption, mentions) => {
            const jpegThumbnail = await buildJpegThumbnailBase64(image);
            const sent = await sock.sendMessage(event.id, {
              image,
              caption,
              mentions,
              jpegThumbnail,
            });
            this.trackSentId(sent?.key?.id);
          },
        });
      }
    });

    sock.ev.on('messages.upsert', async (upsert) => {
      if (upsert.type !== 'notify') {
        return;
      }

      for (const rawMsg of upsert.messages) {
        const chatId = rawMsg.key.remoteJid;
        const msgId = rawMsg.key.id;
        if (!chatId || chatId === 'status@broadcast' || !rawMsg.message) {
          continue;
        }
        if (msgId && this.sentMessageIds.has(msgId)) {
          continue;
        }

        const unwrapped = unwrapMessageContent(rawMsg.message);
        const text = extractText(unwrapped);
        const isGroup = Boolean(isJidGroup(chatId));
        const isFromBotAccount = Boolean(rawMsg.key.fromMe);
        const senderId = isGroup
          ? rawMsg.key.participant ?? chatId
          : isFromBotAccount
            ? sock.user?.id ?? chatId
            : chatId;
        const rawKey = rawMsg.key as { participantAlt?: string; remoteJidAlt?: string };
        const senderAltId = isGroup ? rawKey.participantAlt : rawKey.remoteJidAlt;

        const ctx = getContextInfo(unwrapped);
        const quotedMessage = unwrapMessageContent(ctx?.quotedMessage);
        const quotedParticipant = ctx?.participant ?? undefined;

        const botIds = this.getBotIdentifiers(sock);
        const botIdSet = new Set(botIds);
        const repliedByParticipant = Boolean(
          quotedParticipant && botIdSet.has(normalizeJidUser(quotedParticipant)),
        );
        const repliedByStanza = Boolean(ctx?.stanzaId && this.sentMessageIds.has(ctx.stanzaId));
        const isReplyToBot = repliedByParticipant || repliedByStanza;

        const mentionedJids = (ctx?.mentionedJid ?? []).filter((j): j is string => Boolean(j));
        const mentionedUsers = mentionedJids.map((j) => normalizeJidUser(j));
        const mentionedByJid = mentionedUsers.some((u) => botIdSet.has(u));
        const mentionedInText = botIds.some((id) => text.includes(`@${id}`));
        const isMentionedBot = mentionedByJid || mentionedInText;

        const directMediaKind = classifyMessageMedia(unwrapped);
        const quotedMediaKind = classifyMessageMedia(quotedMessage);

        const downloadDirect = async (): Promise<Buffer | null> => {
          if (directMediaKind === 'none') return null;
          const buf = await downloadMediaMessage(
            rawMsg,
            'buffer',
            {},
            { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage },
          );
          return Buffer.isBuffer(buf) ? buf : null;
        };

        const downloadQuoted = async (): Promise<Buffer | null> => {
          if (quotedMediaKind === 'none' || !quotedMessage) return null;
          const syntheticQuoted = {
            key: { remoteJid: chatId, id: msgId ?? 'quoted' },
            message: quotedMessage,
          } as Parameters<typeof downloadMediaMessage>[0];
          const buf = await downloadMediaMessage(
            syntheticQuoted,
            'buffer',
            {},
            { logger: baileysLogger, reuploadRequest: sock.updateMediaMessage },
          );
          return Buffer.isBuffer(buf) ? buf : null;
        };

        const incoming: IncomingBotMessage = {
          chatId,
          senderId,
          senderAltId,
          senderPushName: rawMsg.pushName ?? undefined,
          isFromBotAccount,
          isGroup,
          isReplyToBot,
          isMentionedBot,
          botMentionTokens: botIds,
          mentionedJids,
          quotedSenderId: quotedParticipant,
          quotedMessageId: ctx?.stanzaId ?? undefined,
          quotedText: extractText(quotedMessage) || undefined,
          text,
          directMediaKind,
          quotedMediaKind,
          downloadDirectMedia: downloadDirect,
          downloadQuotedMedia: downloadQuoted,
          getProfilePicture: (target) => {
            if (target === 'bot') {
              return this.fetchSafeProfilePicture(sock, [sock.user?.id, sock.user?.lid]);
            }
            return this.fetchSafeProfilePicture(sock, [senderId, chatId]);
          },
          getGroupName: async (groupId) => {
            try {
              const meta = await sock.groupMetadata(groupId);
              return meta.subject || null;
            } catch {
              return null;
            }
          },
          resolveGroupParticipantPhone: async (groupId, targetJid) => {
            const targetUser = normalizeJidUser(targetJid);
            if (targetJid.toLowerCase().endsWith('@s.whatsapp.net') && /^\d{7,15}$/.test(targetUser)) {
              return targetUser;
            }
            try {
              const meta = await sock.groupMetadata(groupId);
              const found = meta.participants.find((p) => {
                const idUser = normalizeJidUser(p.id);
                const lidUser = p.lid ? normalizeJidUser(p.lid) : '';
                const pnUser = p.phoneNumber ? normalizeJidUser(p.phoneNumber) : '';
                return idUser === targetUser || lidUser === targetUser || pnUser === targetUser;
              });
              if (found?.phoneNumber) {
                const digits = normalizeJidUser(found.phoneNumber).replace(/[^\d]/g, '');
                if (digits.length >= 7 && digits.length <= 15) {
                  return digits;
                }
              }
              if (found?.id && found.id.toLowerCase().endsWith('@s.whatsapp.net')) {
                const digits = normalizeJidUser(found.id).replace(/[^\d]/g, '');
                if (digits.length >= 7 && digits.length <= 15) {
                  return digits;
                }
              }
            } catch {
              // Fallback to raw JID
            }
            return null;
          },
          leaveGroup: async (groupId) => {
            await sock.groupLeave(groupId);
          },
          isBotGroupAdmin: async (groupId) => {
            try {
              const meta = await sock.groupMetadata(groupId);
              return meta.participants.some((p) => {
                const idUser = normalizeJidUser(p.id);
                const pnUser = p.phoneNumber ? normalizeJidUser(p.phoneNumber) : '';
                const lidUser = p.lid ? normalizeJidUser(p.lid) : '';
                const isMe =
                  botIdSet.has(idUser) ||
                  (Boolean(pnUser) && botIdSet.has(pnUser)) ||
                  (Boolean(lidUser) && botIdSet.has(lidUser));
                return Boolean(isMe && (p.admin === 'admin' || p.admin === 'superadmin'));
              });
            } catch {
              return false;
            }
          },
          kickGroupParticipant: async (groupId, targetJidOrPhone) => {
            try {
              const meta = await sock.groupMetadata(groupId);
              const targetUser = normalizeJidUser(targetJidOrPhone).replace(/[^\d]/g, '') || normalizeJidUser(targetJidOrPhone);
              const found = meta.participants.find((p) => {
                const idUser = normalizeJidUser(p.id);
                const pnUser = p.phoneNumber ? normalizeJidUser(p.phoneNumber) : '';
                const lidUser = p.lid ? normalizeJidUser(p.lid) : '';
                return idUser === targetUser || pnUser === targetUser || lidUser === targetUser;
              });
              if (!found) {
                return { ok: false, reason: 'not_in_group' };
              }
              await sock.groupParticipantsUpdate(groupId, [found.id], 'remove');
              return { ok: true };
            } catch (err) {
              return {
                ok: false,
                reason: err instanceof Error ? err.message : 'kick_failed',
              };
            }
          },
          addGroupParticipant: async (groupId, phoneDigits) => {
            const digits = phoneDigits.replace(/[^\d]/g, '');
            if (digits.length < 7 || digits.length > 15) {
              return { ok: false, reason: 'invalid_phone' };
            }
            try {
              const jid = `${digits}@s.whatsapp.net`;
              const results = await sock.groupParticipantsUpdate(groupId, [jid], 'add');
              const first = Array.isArray(results) ? results[0] : undefined;
              const status = first?.status ? String(first.status) : '200';
              if (status === '200') {
                return { ok: true, status };
              }
              return { ok: false, status, reason: `wa_status_${status}` };
            } catch (err) {
              return {
                ok: false,
                reason: err instanceof Error ? err.message : 'add_failed',
              };
            }
          },
          sendMessageToChat: async (targetChatId, body, quotedMessageId) => {
            const quotedMsg = quotedMessageId ? this.sentMessagesById.get(quotedMessageId) : undefined;
            const sent = await sock.sendMessage(
              targetChatId,
              { text: body },
              quotedMsg ? { quoted: quotedMsg } : undefined,
            );
            this.trackSentId(sent?.key?.id, sent);
          },
          replyText: async (reply, mentions) => {
            const sent = await sock.sendMessage(chatId, { text: reply, mentions }, { quoted: rawMsg });
            this.trackSentId(sent?.key?.id);
          },
          replyImage: async (image, caption, mentions) => {
            const safePhoto = await ensureWhatsAppPhotoBuffer(image);
            const jpegThumbnail = await buildJpegThumbnailBase64(safePhoto);
            const sent = await sock.sendMessage(
              chatId,
              { image: safePhoto, caption, mentions, jpegThumbnail },
              { quoted: rawMsg },
            );
            const sentId = sent?.key?.id ?? null;
            this.trackSentId(sentId, sent);
            return sentId;
          },
          replySticker: async (webp, options?: StickerSendOptions) => {
            if (options?.sound) {
              const dur = options.soundDurationSeconds ?? 1;
              if (dur > BAILEYS_BUILT_IN_SOUND_LIMIT_SEC) {
                const sentId = await this.sendExtendedSoundSticker(
                  sock,
                  chatId,
                  webp,
                  options.sound,
                  Boolean(options.isAnimated),
                  dur,
                  rawMsg,
                  baileysLogger,
                );
                this.trackSentId(sentId);
                return;
              }
              const sent = await sock.sendMessage(
                chatId,
                {
                  sticker: webp,
                  isAnimated: options.isAnimated,
                  width: 512,
                  height: 512,
                  sound: options.sound,
                },
                { quoted: rawMsg },
              );
              this.trackSentId(sent?.key?.id);
              return;
            }
            const sent = await sock.sendMessage(
              chatId,
              { sticker: webp, isAnimated: options?.isAnimated, width: 512, height: 512 },
              { quoted: rawMsg },
            );
            this.trackSentId(sent?.key?.id);
          },
          replyVideo: async (mp4, caption) => {
            const sent = await sock.sendMessage(
              chatId,
              { video: mp4, mimetype: 'video/mp4', caption },
              { quoted: rawMsg },
            );
            this.trackSentId(sent?.key?.id);
          },
          sendTyping: async (active) => {
            try {
              await sock.sendPresenceUpdate(active ? 'composing' : 'paused', chatId);
            } catch {
              // Presence updates are best-effort
            }
          },
          tryDeleteIncoming: async () => {
            try {
              if (!isFromBotAccount) {
                if (!isGroup) {
                  // WhatsApp does not allow revoking another user's message in DMs
                  return;
                }
                const meta = await sock.groupMetadata(chatId);
                const isBotGroupAdmin = meta.participants.some((p) => {
                  const idUser = normalizeJidUser(p.id);
                  const pnUser = p.phoneNumber ? normalizeJidUser(p.phoneNumber) : '';
                  const lidUser = p.lid ? normalizeJidUser(p.lid) : '';
                  const isMe =
                    botIdSet.has(idUser) ||
                    (Boolean(pnUser) && botIdSet.has(pnUser)) ||
                    (Boolean(lidUser) && botIdSet.has(lidUser));
                  return Boolean(isMe && (p.admin === 'admin' || p.admin === 'superadmin'));
                });
                if (!isBotGroupAdmin) {
                  return;
                }
              }
              await sock.sendMessage(chatId, { delete: rawMsg.key });
            } catch {
              // Deleting messages in groups may fail if bot is not admin; ignore gracefully
            }
          },
        };

        await this.router.handleMessage(incoming);
      }
    });
  }
}
