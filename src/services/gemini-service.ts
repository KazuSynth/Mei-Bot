import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import {
  normalizeCanonicalUserId,
  type BotDatabase,
  type StoredUser,
  type UserTempBan,
} from '../db/database.ts';
import { ValidationError } from '../utils/errors.ts';
import type { GeminiWebAdapter } from './gemini-web-adapter.ts';
import {
  extractGroupStyleTerms,
  extractUserFacts,
  formatGroupMemoryBlock,
} from './group-memory.ts';
import { parseMeiAiActions } from './mei-actions.ts';
import { MEI_SYSTEM_INSTRUCTION, sanitizeLlmOutput } from './mei-persona.ts';

const MAX_USER_PROMPT_CHARS = 2500;
const MAX_USERNAME_CHARS = 24;
const MIN_USERNAME_CHARS = 2;
const CHAT_IDLE_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes auto-pause for continuous DM mode
const PROMPT_VERSION_TAG = createHash('sha256')
  .update(MEI_SYSTEM_INSTRUCTION)
  .digest('hex')
  .slice(0, 8);
const GEMINI_WEB_META_PREFIX = `gweb:v${PROMPT_VERSION_TAG}:`;
const GEMINI_WEB_HISTORY_TURNS = 16;

export interface SenderIdentity {
  userId: string;
  senderAltId?: string;
  pushName?: string;
  isGroup?: boolean;
}

export type UsernameRegistrationOutcome =
  | { status: 'ok'; userId: string; username: string; isNew: boolean }
  | { status: 'taken' }
  | { status: 'invalid'; reason: 'empty' | 'spaces' | 'length' | 'chars' };

/**
 * Sanitizes a WhatsApp display name (pushName) before inserting into LLM context.
 * Blocks brackets, newlines, and control characters to prevent username-based prompt injection (LLM01).
 */
export function sanitizeUsername(rawName: string | undefined, fallbackUserId: string): string {
  if (rawName) {
    const cleaned = rawName
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/[\[\]\r\n:]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_USERNAME_CHARS);
    if (cleaned.length >= 1) {
      return cleaned;
    }
  }
  const digits = (fallbackUserId.split(':')[0] ?? fallbackUserId)
    .split('@')[0]
    ?.replace(/[^\d]/g, '');
  if (digits && digits.length >= 4) {
    return `Usuario_${digits.slice(-4)}`;
  }
  return 'Usuario';
}

export interface GeminiServiceOptions {
  db: BotDatabase;
  webClient: GeminiWebAdapter;
  logger: Logger;
  now?: () => number;
  aiDisabledByConfig?: boolean;
}

export class GeminiChatService {
  private readonly db: BotDatabase;
  private readonly webClient: GeminiWebAdapter;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly aiDisabledByConfig: boolean;

  constructor(options: GeminiServiceOptions) {
    this.db = options.db;
    this.webClient = options.webClient;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.aiDisabledByConfig = Boolean(options.aiDisabledByConfig);
  }

  getActiveModelName(): string {
    return this.webClient.getModelLabel?.() ?? 'DeepSeek API (deepseek-chat)';
  }

  /**
   * Returns true if the sender (resolved by canonical phone number) has explicitly
   * registered a persistent unique username (required to use bot commands and AI).
   */
  isUserRegistered(userId: string, senderAltId?: string): boolean {
    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    return this.db.isUserRegistered(canonicalId);
  }

  getRegisteredUsername(userId: string, senderAltId?: string): string | null {
    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    return this.db.getRegisteredUser(canonicalId)?.username ?? null;
  }

  listRegisteredUsers(): StoredUser[] {
    return this.db.listRegisteredUsers();
  }

  findUserByUsername(username: string): StoredUser | null {
    return this.db.findUserByUsername(username);
  }

  deleteRegisteredUser(userId: string): boolean {
    return this.db.deleteUser(userId);
  }

  banUserTemporarily(userId: string, durationMs: number, bannedBy: string): UserTempBan {
    return this.db.banUserTemporarily(userId, durationMs, bannedBy, this.now());
  }

  getActiveUserBan(userId: string, senderAltId?: string): UserTempBan | null {
    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    return this.db.getActiveUserBan(canonicalId, this.now());
  }

  unbanUser(userId: string): boolean {
    return this.db.unbanUser(userId);
  }

  listActiveUserBans(): UserTempBan[] {
    return this.db.listActiveUserBans(this.now());
  }

  getNow(): number {
    return this.now();
  }

  /**
   * Registers or updates a globally unique single-word persistent username bound to the sender's phone number.
   * No spaces are allowed; only one person (one canonical phone ID) can own a given username.
   */
  registerUniqueUsername(
    userId: string,
    rawNickname: string,
    senderAltId?: string,
  ): UsernameRegistrationOutcome {
    const trimmed = rawNickname.replace(/[\x00-\x1f\x7f]/g, '').trim();

    if (!trimmed) {
      return { status: 'invalid', reason: 'empty' };
    }
    if (/\s/.test(trimmed)) {
      return { status: 'invalid', reason: 'spaces' };
    }
    if (trimmed.length < MIN_USERNAME_CHARS || trimmed.length > MAX_USERNAME_CHARS) {
      return { status: 'invalid', reason: 'length' };
    }
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,23}$/u.test(trimmed)) {
      return { status: 'invalid', reason: 'chars' };
    }

    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    const result = this.db.registerUniqueUser(canonicalId, trimmed, this.now());
    if (result.status === 'taken') {
      return { status: 'taken' };
    }
    return {
      status: 'ok',
      userId: result.userId,
      username: result.username,
      isNew: result.isNew,
    };
  }

  resolveSpeakerName(userId: string, pushName?: string, senderAltId?: string): string {
    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    const registered = this.db.getRegisteredUser(canonicalId);
    if (registered) {
      return registered.username;
    }
    return sanitizeUsername(pushName, canonicalId);
  }

  /**
   * Passively records a normal group chat message AND learns group slang/expressions
   * plus member facts in SQLite so Mei sounds like a real member of that specific group.
   * Does NOT grant AI/bot registration permission to unregistered users.
   */
  recordAmbientMessage(chatId: string, rawMessage: string, sender: SenderIdentity): string {
    const senderName = this.resolveSpeakerName(sender.userId, sender.pushName, sender.senderAltId);
    const cleaned = rawMessage.replace(/\u0000/g, '').trim().slice(0, 400);
    if (cleaned) {
      const now = this.now();
      this.db.appendChatMessage(chatId, 'user', cleaned, now, senderName);
      this.learnFromMessage(chatId, cleaned, sender, senderName, now);
    }
    return senderName;
  }

  getStoredUsername(userId: string, senderAltId?: string): string | null {
    return this.getRegisteredUsername(userId, senderAltId);
  }

  isGlobalAiEnabled(): boolean {
    if (this.aiDisabledByConfig) {
      return false;
    }
    return this.db.isAiEnabled();
  }

  setGlobalAiEnabled(enabled: boolean): void {
    this.db.setAiEnabled(enabled, this.now());
  }

  isActiveSession(chatId: string): boolean {
    const session = this.db.getChatSession(chatId);
    if (!session || !session.active) {
      return false;
    }
    if (this.now() - session.updatedAt > CHAT_IDLE_TIMEOUT_MS) {
      this.db.upsertChatSession({
        chatId,
        active: false,
        lastInteractionId: session.lastInteractionId,
        updatedAt: this.now(),
      });
      return false;
    }
    return true;
  }

  activateChat(chatId: string): void {
    const existing = this.db.getChatSession(chatId);
    this.db.upsertChatSession({
      chatId,
      active: true,
      lastInteractionId: existing?.lastInteractionId ?? null,
      updatedAt: this.now(),
    });
  }

  endChat(chatId: string): void {
    const existing = this.db.getChatSession(chatId);
    this.db.upsertChatSession({
      chatId,
      active: false,
      lastInteractionId: existing?.lastInteractionId ?? null,
      updatedAt: this.now(),
    });
  }

  startNewChat(chatId: string): void {
    this.db.clearChatHistory(chatId);
  }

  async sendMessage(
    chatId: string,
    rawMessage: string,
    sender?: SenderIdentity,
    extraContext?: string,
  ): Promise<string> {
    const userMessage = rawMessage.replace(/\u0000/g, '').trim();
    if (!userMessage) {
      throw new ValidationError('Empty prompt', 'Escríbeme algo para que pueda responderte.');
    }
    if (userMessage.length > MAX_USER_PROMPT_CHARS) {
      throw new ValidationError(
        'Prompt exceeds character cap',
        `Tu mensaje es demasiado largo (máximo ${MAX_USER_PROMPT_CHARS} caracteres). Divídelo un poco.`,
      );
    }

    const senderName = sender
      ? this.resolveSpeakerName(sender.userId, sender.pushName, sender.senderAltId)
      : null;
    const now = this.now();

    if (sender && senderName) {
      this.learnFromMessage(chatId, userMessage, sender, senderName, now);
    }

    const formattedInput = senderName ? `${senderName} dice: ${userMessage}` : userMessage;
    const session = this.db.getChatSession(chatId);
    const existingMeta = this.parseWebSessionMetadata(session?.lastInteractionId);
    const history = this.db.getRecentMessages(chatId, GEMINI_WEB_HISTORY_TURNS);

    // Just-in-time retrieval of learned group style & speaker facts
    const priorityUserId = sender
      ? normalizeCanonicalUserId(sender.userId, sender.senderAltId)
      : undefined;
    const styleTerms = this.db.getTopGroupStyleTerms(chatId, 2, 10);
    const facts = this.db.getChatMemoryFacts(chatId, priorityUserId, 10);
    const baseMemory = formatGroupMemoryBlock(styleTerms, facts);
    const extraClean = extraContext?.trim() ?? '';
    const groupMemory =
      baseMemory && extraClean
        ? `${baseMemory}\n${extraClean}`
        : baseMemory || extraClean || undefined;

    const response = await this.webClient.sendChat({
      chatId,
      prompt: formattedInput,
      systemInstruction: MEI_SYSTEM_INSTRUCTION,
      groupMemory,
      history: history.map((m) => ({
        role: m.role,
        senderName: m.senderName,
        content: m.content,
      })),
      metadata: existingMeta,
    });

    const sanitizedReply = sanitizeLlmOutput(response.text);
    const historyText = parseMeiAiActions(sanitizedReply).text || sanitizedReply;
    const timestamp = this.now();
    const persistedInteractionId = response.metadata
      ? `${GEMINI_WEB_META_PREFIX}${JSON.stringify(response.metadata)}`
      : session?.lastInteractionId ?? null;

    this.db.appendChatMessage(chatId, 'user', userMessage, timestamp, senderName);
    this.db.appendChatMessage(chatId, 'model', historyText, timestamp + 1, 'Mei');
    this.db.upsertChatSession({
      chatId,
      active: true,
      lastInteractionId: persistedInteractionId,
      updatedAt: timestamp,
    });

    this.logger.debug(
      { chatId, model: this.getActiveModelName(), hasMeta: Boolean(response.metadata) },
      'AI chat turn completed',
    );
    return sanitizedReply;
  }

  private learnFromMessage(
    chatId: string,
    text: string,
    sender: SenderIdentity,
    senderName: string,
    now: number,
  ): void {
    try {
      const styleTerms = extractGroupStyleTerms(text);
      if (styleTerms.length > 0) {
        this.db.recordGroupStyleTerms(chatId, styleTerms, now);
      }

      const facts = extractUserFacts(text);
      if (facts.length > 0) {
        const canonicalId = normalizeCanonicalUserId(sender.userId, sender.senderAltId);
        for (const fact of facts) {
          this.db.upsertUserMemoryFact(chatId, canonicalId, senderName, fact, now);
        }
      }
    } catch (err) {
      // Memory writes must never block chat responses (memory-systems guideline)
      this.logger.warn(
        { chatId, err: err instanceof Error ? err.message : 'unknown' },
        'Non-fatal error updating group learning memory',
      );
    }
  }

  private parseWebSessionMetadata(lastInteractionId: string | null | undefined): string[] | null {
    if (!lastInteractionId || !lastInteractionId.startsWith(GEMINI_WEB_META_PREFIX)) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(lastInteractionId.slice(GEMINI_WEB_META_PREFIX.length));
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        return parsed as string[];
      }
      return null;
    } catch {
      return null;
    }
  }
}
