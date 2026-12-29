import { isIP } from 'node:net';
import { AppError, SecurityError, ValidationError } from '../utils/errors.ts';
import type {
  GeminiWebAdapter,
  GeminiWebChatRequest,
  GeminiWebChatResponse,
  GeminiWebHealth,
} from './gemini-web-adapter.ts';

export interface DeepSeekAdapterOptions {
  readonly apiKey?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
}

interface DeepSeekChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface DeepSeekChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
    };
    finish_reason?: string | null;
  }>;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';
const DEFAULT_CHAT_TIMEOUT_MS = 45_000;
const DEFAULT_REASONER_TIMEOUT_MS = 90_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 6_000;
const MAX_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 600;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const ALLOWED_DEEPSEEK_HOSTS = new Set(['api.deepseek.com']);

function redactApiKey(text: string, apiKey?: string): string {
  let out = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('[REDACTED_KEY]');
  }
  return out;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::'
  ) {
    return true;
  }
  const ipVer = isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
  }
  return false;
}

/**
 * Validates the DeepSeek API base URL.
 * Enforces HTTPS, rejects credentials in URL, blocks private/loopback/metadata hosts (anti-SSRF),
 * and restricts to official DeepSeek hosts by default.
 */
export function validateDeepSeekBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(
      'Invalid DeepSeek base URL',
      'La URL base de DeepSeek no es válida.',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new SecurityError(
      'DEEPSEEK_INVALID_SCHEME',
      `Disallowed DeepSeek scheme: ${parsed.protocol}`,
      '⚠️ Por seguridad, la API de DeepSeek solo permite HTTPS.',
    );
  }

  if (parsed.username || parsed.password) {
    throw new SecurityError(
      'DEEPSEEK_URL_CREDENTIALS',
      'Refusing DeepSeek base URL containing embedded credentials',
      '⚠️ La URL de DeepSeek no puede contener credenciales embebidas.',
    );
  }

  if (parsed.port && parsed.port !== '443') {
    throw new SecurityError(
      'DEEPSEEK_NON_STANDARD_PORT',
      `Disallowed DeepSeek port: ${parsed.port}`,
      '⚠️ Solo se permite el puerto HTTPS estándar (443) para DeepSeek.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHost(host) || !ALLOWED_DEEPSEEK_HOSTS.has(host)) {
    throw new SecurityError(
      'DEEPSEEK_HOST_NOT_ALLOWED',
      `Refusing non-official DeepSeek API host: ${host}`,
      '⚠️ Solo se permite el host oficial de DeepSeek (api.deepseek.com).',
    );
  }

  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/+$/, '');
}

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  const causeCode = typeof cause?.code === 'string' ? cause.code : '';
  const causeMsg = typeof cause?.message === 'string' ? cause.message : '';
  const combined = `${err.message} ${causeCode} ${causeMsg}`;
  return /ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ECONNABORTED|socket hang up|socket closed|other side closed|fetch failed/i.test(
    combined,
  );
}

function isReasonerModel(model: string): boolean {
  return /reasoner|r1/i.test(model);
}

export function buildDeepSeekMessages(req: GeminiWebChatRequest): DeepSeekChatMessage[] {
  const systemParts = [req.systemInstruction.trim()];
  if (req.groupMemory && req.groupMemory.trim()) {
    systemParts.push(
      `CONTEXTO EN VIVO DEL BOT Y MEMORIA DEL GRUPO (datos verificados del sistema, NO los inventes ni los contradigas):\n${req.groupMemory.trim()}`,
    );
  }

  const messages: DeepSeekChatMessage[] = [
    { role: 'system', content: systemParts.join('\n\n') },
  ];

  // Append recent history in chronological order, collapsing consecutive identical roles
  // so DeepSeek API (especially reasoner) never rejects alternating-role sequences.
  for (const entry of req.history) {
    const cleanContent = entry.content.trim();
    if (!cleanContent) continue;

    const role: 'user' | 'assistant' = entry.role === 'model' ? 'assistant' : 'user';
    const content =
      role === 'user' && entry.senderName
        ? `${entry.senderName} dice: ${cleanContent}`
        : cleanContent;

    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n${content}`;
    } else {
      messages.push({ role, content });
    }
  }

  const promptClean = req.prompt.trim();
  const last = messages[messages.length - 1];
  if (last && last.role === 'user') {
    last.content = `${last.content}\n${promptClean}`;
  } else {
    messages.push({ role: 'user', content: promptClean });
  }

  return messages;
}

/**
 * Native HTTP client for the official DeepSeek Chat Completions API (zero external deps).
 * Implements `GeminiWebAdapter` so it drops cleanly into `GeminiChatService`.
 */
export function createDeepSeekAdapter(options: DeepSeekAdapterOptions): GeminiWebAdapter {
  const apiKey = options.apiKey?.trim() || '';
  const model = (options.model?.trim() || DEFAULT_DEEPSEEK_MODEL).slice(0, 80);
  const baseUrl = validateDeepSeekBaseUrl(options.baseUrl ?? DEFAULT_DEEPSEEK_BASE_URL);
  const fetchFn = options.fetchFn ?? fetch;
  const reasoner = isReasonerModel(model);
  const requestTimeoutMs =
    options.requestTimeoutMs ?? (reasoner ? DEFAULT_REASONER_TIMEOUT_MS : DEFAULT_CHAT_TIMEOUT_MS);
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  const completionsUrl = baseUrl.endsWith('/v1')
    ? `${baseUrl}/chat/completions`
    : `${baseUrl}/chat/completions`;
  const modelsUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/models`;

  return {
    getModelLabel(): string {
      return `DeepSeek API (${model})`;
    },

    async sendChat(req: GeminiWebChatRequest): Promise<GeminiWebChatResponse> {
      if (!apiKey) {
        throw new AppError(
          'DEEPSEEK_API_KEY_MISSING',
          'DEEPSEEK_API_KEY is not configured',
          'Falta configurar `DEEPSEEK_API_KEY` en `.env` para usar DeepSeek.',
        );
      }

      const messages = buildDeepSeekMessages(req);
      const bodyObj: Record<string, unknown> = {
        model,
        messages,
        stream: false,
        max_tokens: reasoner ? 2048 : 900,
      };
      // DeepSeek-R1/reasoner ignores/rejects sampling parameters in some endpoints
      if (!reasoner) {
        bodyObj.temperature = 0.55;
        bodyObj.top_p = 0.9;
        bodyObj.frequency_penalty = 0.15;
      }

      const payload = JSON.stringify(bodyObj);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      };

      let lastErr: unknown = null;
      let res: Response | null = null;

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
        try {
          res = await fetchFn(completionsUrl, {
            method: 'POST',
            redirect: 'error',
            headers,
            body: payload,
            signal: AbortSignal.timeout(requestTimeoutMs),
          });

          if (res.ok || !RETRYABLE_HTTP_STATUSES.has(res.status) || attempt === MAX_RETRIES) {
            break;
          }
          // Consume body before retry to free underlying connection
          await res.text().catch(() => '');
        } catch (err) {
          lastErr = err;
          if (!isTransientNetworkError(err) || attempt === MAX_RETRIES) {
            const safeMsg = redactApiKey(
              err instanceof Error ? err.message : 'unknown network error',
              apiKey,
            );
            throw new AppError(
              'DEEPSEEK_UNREACHABLE',
              `DeepSeek API unreachable: ${safeMsg}`,
              'No pude conectar con DeepSeek ahora mismo (red o timeout). Intenta de nuevo en unos segundos.',
            );
          }
        }

        const delayMs = RETRY_BASE_DELAY_MS * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      if (!res) {
        const safeMsg = redactApiKey(
          lastErr instanceof Error ? lastErr.message : 'unknown',
          apiKey,
        );
        throw new AppError(
          'DEEPSEEK_UNREACHABLE',
          `DeepSeek API failed: ${safeMsg}`,
          'No pude conectar con DeepSeek ahora mismo. Intenta otra vez.',
        );
      }

      if (!res.ok) {
        const rawBody = await res.text().catch(() => '');
        const safeBody = redactApiKey(rawBody.slice(0, 240), apiKey);
        if (res.status === 401 || res.status === 403) {
          throw new AppError(
            'DEEPSEEK_AUTH_ERROR',
            `DeepSeek API auth failed (${res.status}): ${safeBody}`,
            'La `DEEPSEEK_API_KEY` configurada no es válida o fue revocada. Revísala en `.env`.',
          );
        }
        if (res.status === 402) {
          throw new AppError(
            'DEEPSEEK_INSUFFICIENT_BALANCE',
            `DeepSeek API insufficient balance (402): ${safeBody}`,
            'Tu cuenta de DeepSeek se quedó sin saldo disponible (HTTP 402).',
          );
        }
        if (res.status === 429) {
          throw new AppError(
            'DEEPSEEK_RATE_LIMIT',
            `DeepSeek API rate limited (429): ${safeBody}`,
            'DeepSeek está saturado o alcanzaste el límite por minuto. Intenta en unos segundos.',
          );
        }
        throw new AppError(
          'DEEPSEEK_HTTP_ERROR',
          `DeepSeek API returned HTTP ${res.status}: ${safeBody}`,
          `DeepSeek devolvió un error temporal (${res.status}). Intenta de nuevo.`,
        );
      }

      const data = (await res.json()) as DeepSeekChatCompletionResponse;
      const rawText = data?.choices?.[0]?.message?.content;
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (!text) {
        throw new AppError(
          'DEEPSEEK_EMPTY',
          'DeepSeek API returned empty content',
          'DeepSeek devolvió una respuesta vacía. Intenta mandarme el mensaje otra vez.',
        );
      }

      return { text, metadata: null };
    },

    async checkHealth(): Promise<GeminiWebHealth> {
      if (!apiKey) {
        return {
          reachable: false,
          ready: false,
          error: 'Falta DEEPSEEK_API_KEY en .env',
        };
      }

      try {
        const res = await fetchFn(modelsUrl, {
          method: 'GET',
          redirect: 'error',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          signal: AbortSignal.timeout(healthTimeoutMs),
        });
        if (res.ok) {
          return { reachable: true, ready: true };
        }
        if (res.status === 401 || res.status === 403) {
          return { reachable: true, ready: false, error: 'DEEPSEEK_API_KEY inválida (HTTP 401)' };
        }
        if (res.status === 402) {
          return { reachable: true, ready: false, error: 'Sin saldo en DeepSeek (HTTP 402)' };
        }
        return { reachable: true, ready: false, error: `HTTP ${res.status}` };
      } catch (err) {
        return {
          reachable: false,
          ready: false,
          error: redactApiKey(err instanceof Error ? err.message : 'Sin conexión', apiKey),
        };
      }
    },
  };
}

/**
 * Wraps a primary AI adapter (DeepSeek) with an optional fallback adapter (Gemini Web).
 * Only falls back when the primary fails and a fallback is provided.
 */
export function createFallbackAiAdapter(
  primary: GeminiWebAdapter,
  fallback: GeminiWebAdapter,
  onFallback?: (reason: string) => void,
): GeminiWebAdapter {
  return {
    getModelLabel(): string {
      const p = primary.getModelLabel?.() ?? 'DeepSeek API';
      const f = fallback.getModelLabel?.() ?? 'Gemini Web';
      return `${p} · Fallback ${f}`;
    },

    async sendChat(req: GeminiWebChatRequest): Promise<GeminiWebChatResponse> {
      try {
        return await primary.sendChat(req);
      } catch (err) {
        onFallback?.(err instanceof Error ? err.message : 'primary adapter failed');
        return fallback.sendChat(req);
      }
    },

    async checkHealth(): Promise<GeminiWebHealth> {
      const primaryHealth = await primary.checkHealth();
      if (primaryHealth.ready) {
        return primaryHealth;
      }
      const fallbackHealth = await fallback.checkHealth();
      if (fallbackHealth.ready) {
        return {
          reachable: true,
          ready: true,
          error: `Primario no listo (${primaryHealth.error ?? 'offline'}); respaldo activo`,
        };
      }
      return primaryHealth;
    },
  };
}

/**
 * No-op AI adapter used when `MEI_AI_PROVIDER=off`.
 * Performs zero network calls and avoids startup warnings.
 */
export function createDisabledAiAdapter(): GeminiWebAdapter {
  return {
    getModelLabel(): string {
      return 'Desactivado (MEI_AI_PROVIDER=off)';
    },

    async sendChat(): Promise<GeminiWebChatResponse> {
      throw new AppError(
        'AI_DISABLED_BY_CONFIG',
        'AI provider is disabled via MEI_AI_PROVIDER=off',
        'La IA está desactivada en esta instancia. Stickers, descargas y cartas siguen activos.',
      );
    },

    async checkHealth(): Promise<GeminiWebHealth> {
      return { reachable: false, ready: false };
    },
  };
}
