import { GoogleGenAI } from '@google/genai';
import type { Logger } from 'pino';
import { AiProvider } from '../config/config.ts';
import {
  normalizeCanonicalUserId,
  type BotDatabase,
  type StoredUser,
  type UserTempBan,
} from '../db/database.ts';
import { AppError, ValidationError } from '../utils/errors.ts';
import {
  chooseLocalMaxTokens,
  type LocalChatMessage,
  type LocalLlmAdapter,
} from './local-llm-adapter.ts';
import type { GeminiWebAdapter } from './gemini-web-adapter.ts';
import { MEI_SYSTEM_INSTRUCTION, sanitizeLlmOutput } from './mei-persona.ts';

const GEMINI_WEB_META_PREFIX = 'gweb:';
const GEMINI_WEB_HISTORY_TURNS = 16;

const MAX_USER_PROMPT_CHARS = 2500;
const MAX_USERNAME_CHARS = 24;
const MIN_USERNAME_CHARS = 2;
const CHAT_IDLE_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes auto-pause for continuous DM mode
const LOCAL_CONTEXT_TURNS = 6; // Lean context for fast prompt evaluation on CPU laptops & Redmi 9T
const LOCAL_HISTORY_CLIP_CHARS = 180;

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

export interface InteractionResult {
  id: string;
  output_text?: string | null;
}

export interface GeminiClientAdapter {
  createInteraction(params: {
    model: string;
    input: string;
    system_instruction: string;
    previous_interaction_id?: string;
    store: boolean;
  }): Promise<InteractionResult>;
}

/**
 * Sanitizes a WhatsApp display name (pushName) before persisting or inserting into LLM context.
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

export function createGoogleGenAiAdapter(apiKey: string): GeminiClientAdapter {
  const client = new GoogleGenAI({ apiKey });
  return {
    async createInteraction(params) {
      const response = await client.interactions.create({
        model: params.model,
        input: params.input,
        system_instruction: params.system_instruction,
        previous_interaction_id: params.previous_interaction_id,
        store: params.store,
      });
      return {
        id: response.id,
        output_text: response.output_text ?? null,
      };
    },
  };
}

export interface GeminiServiceOptions {
  db: BotDatabase;
  client?: GeminiClientAdapter;
  webClient?: GeminiWebAdapter;
  localClient?: LocalLlmAdapter;
  defaultProvider?: AiProvider;
  model: string;
  localModel?: string;
  logger: Logger;
  now?: () => number;
}

export class GeminiChatService {
  private readonly db: BotDatabase;
  private readonly client?: GeminiClientAdapter;
  private readonly webClient?: GeminiWebAdapter;
  private readonly localClient?: LocalLlmAdapter;
  private readonly defaultProvider: AiProvider;
  private readonly model: string;
  private readonly localModel: string;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(options: GeminiServiceOptions) {
    this.db = options.db;
    this.client = options.client;
    this.webClient = options.webClient;
    this.localClient = options.localClient;
    this.model = options.model;
    this.localModel = options.localModel ?? 'qwen2.5:1.5b';
    this.defaultProvider =
      options.defaultProvider ??
      (options.webClient
        ? AiProvider.GeminiWeb
        : options.localClient
          ? AiProvider.Local
          : AiProvider.Gemini);
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
  }

  getActiveProvider(): AiProvider {
    const saved = this.db.getSetting('ai_provider');
    if (saved === AiProvider.GeminiWeb && this.webClient) {
      return AiProvider.GeminiWeb;
    }
    if (saved === AiProvider.Local && this.localClient) {
      return AiProvider.Local;
    }
    if (saved === AiProvider.Gemini && this.client) {
      return AiProvider.Gemini;
    }
    if (this.defaultProvider === AiProvider.GeminiWeb && this.webClient) {
      return AiProvider.GeminiWeb;
    }
    if (this.defaultProvider === AiProvider.Local && this.localClient) {
      return AiProvider.Local;
    }
    if (this.webClient) {
      return AiProvider.GeminiWeb;
    }
    if (this.client) {
      return AiProvider.Gemini;
    }
    return AiProvider.Local;
  }

  setActiveProvider(provider: AiProvider): boolean {
    if (provider === AiProvider.GeminiWeb && !this.webClient) {
      return false;
    }
    if (provider === AiProvider.Local && !this.localClient) {
      return false;
    }
    if (provider === AiProvider.Gemini && !this.client) {
      return false;
    }
    this.db.setSetting('ai_provider', provider, this.now());
    return true;
  }

  getActiveModelName(): string {
    const provider = this.getActiveProvider();
    if (provider === AiProvider.GeminiWeb) {
      return 'Gemini Web (Persistente)';
    }
    return provider === AiProvider.Local ? this.localModel : this.model;
  }

  hasGeminiWebConfigured(): boolean {
    return Boolean(this.webClient);
  }

  hasGeminiConfigured(): boolean {
    return Boolean(this.client);
  }

  hasLocalConfigured(): boolean {
    return Boolean(this.localClient);
  }

  async warmupLocalModel(): Promise<boolean> {
    if (!this.localClient?.warmup) {
      return false;
    }
    return this.localClient.warmup(this.localModel);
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
    // Single word only: letters (including accents), numbers, `_`, `-`, `.` (no spaces or injection chars)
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

  /**
   * Resolves the speaker display name for chat history/LLM context.
   * Always prefers the registered phone-bound username and never elevates an unregistered user.
   */
  resolveSpeakerName(userId: string, pushName?: string, senderAltId?: string): string {
    const canonicalId = normalizeCanonicalUserId(userId, senderAltId);
    const registered = this.db.getRegisteredUser(canonicalId);
    if (registered) {
      return registered.username;
    }
    return sanitizeUsername(pushName, canonicalId);
  }

  /**
   * Passively records a normal group chat message (with its speaker's username)
   * so Mei knows who said what before anyone mentions or replies to her.
   * Does NOT grant AI/bot registration permission to unregistered users.
   */
  recordAmbientMessage(chatId: string, rawMessage: string, sender: SenderIdentity): string {
    const senderName = this.resolveSpeakerName(sender.userId, sender.pushName, sender.senderAltId);
    const cleaned = rawMessage.replace(/\u0000/g, '').trim().slice(0, 400);
    if (cleaned) {
      this.db.appendChatMessage(chatId, 'user', cleaned, this.now(), senderName);
    }
    return senderName;
  }

  getStoredUsername(userId: string, senderAltId?: string): string | null {
    return this.getRegisteredUsername(userId, senderAltId);
  }

  isGlobalAiEnabled(): boolean {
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
  ): Promise<string> {
    const userMessage = rawMessage.replace(/\u0000/g, '').trim();
    if (!userMessage) {
      throw new ValidationError('Empty prompt', 'Escríbeme algo para que pueda responderte ✨');
    }
    if (userMessage.length > MAX_USER_PROMPT_CHARS) {
      throw new ValidationError(
        'Prompt exceeds character cap',
        `Tu mensaje es demasiado largo (máximo ${MAX_USER_PROMPT_CHARS} caracteres). ¡Intenta dividirlo un poco!`,
      );
    }

    const senderName = sender
      ? this.resolveSpeakerName(sender.userId, sender.pushName, sender.senderAltId)
      : null;
    const formattedInput = senderName ? `${senderName} dice: ${userMessage}` : userMessage;
    const provider = this.getActiveProvider();

    if (provider === AiProvider.GeminiWeb) {
      return this.sendViaGeminiWeb(chatId, userMessage, formattedInput, senderName);
    }
    if (provider === AiProvider.Local) {
      return this.sendViaLocalLlm(chatId, userMessage, formattedInput, senderName);
    }
    return this.sendViaGemini(chatId, userMessage, formattedInput, senderName);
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

  private async sendViaGeminiWeb(
    chatId: string,
    userMessage: string,
    formattedInput: string,
    senderName: string | null,
  ): Promise<string> {
    if (!this.webClient) {
      throw new AppError(
        'GEMINI_WEB_NOT_CONFIGURED',
        'Gemini Web bridge adapter not configured',
        'El puente de Gemini Web no esta configurado.',
      );
    }

    const session = this.db.getChatSession(chatId);
    const existingMeta = this.parseWebSessionMetadata(session?.lastInteractionId);
    const history = this.db.getRecentMessages(chatId, GEMINI_WEB_HISTORY_TURNS);

    const response = await this.webClient.sendChat({
      chatId,
      prompt: formattedInput,
      systemInstruction: MEI_SYSTEM_INSTRUCTION,
      history: history.map((m) => ({
        role: m.role,
        senderName: m.senderName,
        content: m.content,
      })),
      metadata: existingMeta,
    });

    const sanitizedReply = sanitizeLlmOutput(response.text);
    const timestamp = this.now();
    const persistedInteractionId = response.metadata
      ? `${GEMINI_WEB_META_PREFIX}${JSON.stringify(response.metadata)}`
      : session?.lastInteractionId ?? null;

    this.db.appendChatMessage(chatId, 'user', userMessage, timestamp, senderName);
    this.db.appendChatMessage(chatId, 'model', sanitizedReply, timestamp + 1, 'Mei');
    this.db.upsertChatSession({
      chatId,
      active: true,
      lastInteractionId: persistedInteractionId,
      updatedAt: timestamp,
    });

    return sanitizedReply;
  }

  private async sendViaLocalLlm(
    chatId: string,
    userMessage: string,
    formattedInput: string,
    senderName: string | null,
  ): Promise<string> {
    if (!this.localClient) {
      throw new AppError(
        'LOCAL_LLM_NOT_CONFIGURED',
        'Local LLM adapter not configured',
        '⚠️ La IA local no está configurada.',
      );
    }

    const history = this.db.getRecentMessages(chatId, LOCAL_CONTEXT_TURNS);
    const messages: LocalChatMessage[] = [
      { role: 'system', content: MEI_SYSTEM_INSTRUCTION },
      ...history.map((m): LocalChatMessage => {
        const clipped = m.content.slice(0, LOCAL_HISTORY_CLIP_CHARS);
        return {
          role: m.role === 'model' ? 'assistant' : 'user',
          content: m.role === 'user' && m.senderName ? `${m.senderName} dice: ${clipped}` : clipped,
        };
      }),
      { role: 'user', content: formattedInput },
    ];

    const rawReply = await this.localClient.completeChat({
      model: this.localModel,
      messages,
      maxTokens: chooseLocalMaxTokens(userMessage),
      temperature: 0.8,
    });

    const sanitizedReply = sanitizeLlmOutput(rawReply);
    const timestamp = this.now();
    const existing = this.db.getChatSession(chatId);

    this.db.appendChatMessage(chatId, 'user', userMessage, timestamp, senderName);
    this.db.appendChatMessage(chatId, 'model', sanitizedReply, timestamp + 1, 'Mei');
    this.db.upsertChatSession({
      chatId,
      active: true,
      lastInteractionId: existing?.lastInteractionId ?? null,
      updatedAt: timestamp,
    });

    return sanitizedReply;
  }

  private async sendViaGemini(
    chatId: string,
    userMessage: string,
    formattedInput: string,
    senderName: string | null,
  ): Promise<string> {
    if (!this.client) {
      throw new AppError(
        'GEMINI_NOT_CONFIGURED',
        'Gemini API key not configured',
        '⚠️ Gemini no tiene API Key configurada. Usa IA local con `.admin ia local`.',
      );
    }

    const session = this.db.getChatSession(chatId);
    const previousId = session?.lastInteractionId ?? undefined;

    let interaction: InteractionResult;
    try {
      interaction = await this.client.createInteraction({
        model: this.model,
        input: formattedInput,
        system_instruction: MEI_SYSTEM_INSTRUCTION,
        previous_interaction_id: previousId,
        store: true,
      });
    } catch (err) {
      if (previousId) {
        this.logger.warn(
          { chatId, err: err instanceof Error ? err.message : 'unknown' },
          'Previous Gemini interaction failed or expired; recovering from local rolling context',
        );
        const recoveryInput = this.buildRecoveryPrompt(chatId, formattedInput);
        try {
          interaction = await this.client.createInteraction({
            model: this.model,
            input: recoveryInput,
            system_instruction: MEI_SYSTEM_INSTRUCTION,
            store: true,
          });
        } catch (retryErr) {
          this.logger.error(
            { chatId, err: retryErr instanceof Error ? retryErr.message : 'unknown' },
            'Gemini recovery request failed',
          );
          throw new AppError(
            'GEMINI_ERROR',
            'Gemini API request failed after recovery attempt',
            '⚠️ No pude conectar con Gemini en este momento. Revisa tu cuota o intenta de nuevo en unos segundos.',
          );
        }
      } else {
        this.logger.error(
          { chatId, err: err instanceof Error ? err.message : 'unknown' },
          'Gemini API request failed',
        );
        throw new AppError(
          'GEMINI_ERROR',
          'Gemini API request failed',
          '⚠️ No pude conectar con Gemini en este momento. Revisa tu API Key o intenta de nuevo en unos segundos.',
        );
      }
    }

    const sanitizedReply = sanitizeLlmOutput(interaction.output_text ?? '');
    const timestamp = this.now();

    this.db.appendChatMessage(chatId, 'user', userMessage, timestamp, senderName);
    this.db.appendChatMessage(chatId, 'model', sanitizedReply, timestamp + 1, 'Mei');
    this.db.upsertChatSession({
      chatId,
      active: true,
      lastInteractionId: interaction.id,
      updatedAt: timestamp,
    });

    return sanitizedReply;
  }

  private buildRecoveryPrompt(chatId: string, latestFormattedInput: string): string {
    const history = this.db.getRecentMessages(chatId, 16);
    if (history.length === 0) {
      return latestFormattedInput;
    }
    const transcript = history
      .map((m) => {
        const speaker = m.role === 'model' ? 'Mei' : m.senderName ?? 'Usuario';
        return `${speaker} dice: ${m.content.slice(0, 300)}`;
      })
      .join('\n');

    return [
      'Contexto reciente de nuestra conversación (solo referencia de memoria):',
      transcript,
      '',
      `Nuevo mensaje -> ${latestFormattedInput}`,
    ].join('\n');
  }
}
