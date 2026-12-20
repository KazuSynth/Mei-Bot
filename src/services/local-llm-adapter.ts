import { AppError, SecurityError } from '../utils/errors.ts';

export interface LocalChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LocalLlmAdapter {
  completeChat(params: {
    model: string;
    messages: LocalChatMessage[];
    maxTokens: number;
    temperature?: number;
  }): Promise<string>;
  checkHealth(): Promise<{ reachable: boolean; models: string[] }>;
  warmup?(model: string): Promise<boolean>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOCAL_LLM_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 3_000;
const WARMUP_TIMEOUT_MS = 45_000;
const LOCAL_NUM_CTX = 1024; // Keeps KV cache lean & prompt evaluation fast on CPU-only laptop & Redmi 9T

/**
 * Ensures the local LLM endpoint strictly targets the local loopback interface
 * (prevents SSRF or accidental exfiltration of private WhatsApp chats to remote hosts).
 */
export function validateLocalLlmBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SecurityError(
      'INVALID_LOCAL_LLM_URL',
      `Invalid local LLM URL: ${rawUrl}`,
      'URL del servidor de IA local invalida.',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityError(
      'INVALID_LOCAL_LLM_SCHEME',
      `Disallowed local LLM protocol: ${parsed.protocol}`,
      'Protocolo no permitido para la IA local.',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new SecurityError(
      'NON_LOOPBACK_LOCAL_LLM',
      `Local LLM URL must point to localhost/127.0.0.1 (got ${host})`,
      'Por seguridad, el servidor de IA local solo puede apuntar a 127.0.0.1 / localhost.',
    );
  }

  return parsed.toString().replace(/\/+$/, '');
}

const DEEP_QUERY_PATTERN =
  /\b(investiga|investigar|explica|explicame|explícame|detalla|detallado|resumen|resume|historia|paso a paso|tutorial|guia|guía|compara|diferencia|análisis|analiza|código|codigo|programa)\b/i;

/**
 * Keeps replies snappy (~2-4s) on CPU-only devices (Redmi 9T / Sandy Bridge laptop) for normal chat,
 * expanding token budget only when the user explicitly asks to investigate or explain in depth.
 */
export function chooseLocalMaxTokens(userMessage: string): number {
  if (DEEP_QUERY_PATTERN.test(userMessage) || userMessage.length > 260) {
    return 320;
  }
  return 90;
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  error?: {
    message?: string;
  };
}

interface OllamaNativeChatResponse {
  message?: {
    content?: string | null;
  };
  error?: string;
}

interface OpenAiModelsResponse {
  data?: Array<{ id?: string }>;
}

/**
 * Detects whether the configured loopback URL points to Ollama (`:11434`),
 * allowing us to use `/api/chat` with `keep_alive: "60m"` and `num_ctx: 1024`
 * to eliminate 8-10s model reload delays on CPU laptops.
 */
export function deriveOllamaOrigin(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port === '11434') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Local LLM HTTP client.
 * - Automatically uses Ollama native `/api/chat` when targeting `:11434` (supports `keep_alive: "60m"` + `num_ctx: 1024`!)
 * - Uses OpenAI-compatible `/v1/chat/completions` for `llama.cpp` `llama-server` (`127.0.0.1:8080/v1`) on Redmi 9T / Termux.
 */
export function createOpenAiCompatibleLocalAdapter(rawBaseUrl: string): LocalLlmAdapter {
  const baseUrl = validateLocalLlmBaseUrl(rawBaseUrl);
  const ollamaOrigin = deriveOllamaOrigin(baseUrl);

  return {
    async completeChat(params) {
      if (ollamaOrigin) {
        return completeViaOllamaNative(ollamaOrigin, params);
      }
      return completeViaOpenAiCompat(baseUrl, params);
    },

    async checkHealth() {
      try {
        const res = await fetch(`${baseUrl}/models`, {
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        if (!res.ok) {
          return { reachable: false, models: [] };
        }
        const json = (await res.json()) as OpenAiModelsResponse;
        const models = (json.data ?? [])
          .map((m) => m.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        return { reachable: true, models };
      } catch {
        return { reachable: false, models: [] };
      }
    },

    async warmup(model: string) {
      if (!ollamaOrigin) {
        return false;
      }
      try {
        const res = await fetch(`${ollamaOrigin}/api/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model,
            stream: false,
            keep_alive: '60m',
            options: { num_ctx: LOCAL_NUM_CTX, num_predict: 1 },
            messages: [{ role: 'user', content: 'ok' }],
          }),
          signal: AbortSignal.timeout(WARMUP_TIMEOUT_MS),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

async function completeViaOllamaNative(
  ollamaOrigin: string,
  params: {
    model: string;
    messages: LocalChatMessage[];
    maxTokens: number;
    temperature?: number;
  },
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${ollamaOrigin}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: params.model,
        stream: false,
        keep_alive: '60m',
        options: {
          num_ctx: LOCAL_NUM_CTX,
          num_predict: params.maxTokens,
          temperature: params.temperature ?? 0.8,
          top_p: 0.9,
          repeat_penalty: 1.12,
        },
        messages: params.messages,
      }),
      signal: AbortSignal.timeout(LOCAL_LLM_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'connection error';
    throw new AppError(
      'LOCAL_LLM_UNREACHABLE',
      `Ollama unreachable at ${ollamaOrigin}: ${msg}`,
      'No pude conectar con Ollama local. Revisa que este encendido en tu equipo.',
    );
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new AppError(
      'LOCAL_LLM_HTTP_ERROR',
      `Ollama HTTP ${res.status}: ${bodyText.slice(0, 200)}`,
      'Ollama devolvio un error. Revisa que el modelo este descargado.',
    );
  }

  const payload = (await res.json()) as OllamaNativeChatResponse;
  const content = payload.message?.content;
  if (typeof content !== 'string') {
    throw new AppError(
      'LOCAL_LLM_EMPTY',
      `Ollama returned invalid payload: ${payload.error ?? 'no content'}`,
      'La IA local no devolvio texto valido.',
    );
  }
  return content;
}

async function completeViaOpenAiCompat(
  baseUrl: string,
  params: {
    model: string;
    messages: LocalChatMessage[];
    maxTokens: number;
    temperature?: number;
  },
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: params.model,
        messages: params.messages,
        max_tokens: params.maxTokens,
        temperature: params.temperature ?? 0.8,
        top_p: 0.9,
        stream: false,
      }),
      signal: AbortSignal.timeout(LOCAL_LLM_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'connection error';
    throw new AppError(
      'LOCAL_LLM_UNREACHABLE',
      `Local LLM unreachable at ${baseUrl}: ${msg}`,
      'No pude conectar con la IA local (revisa que llama-server u Ollama este encendido).',
    );
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    throw new AppError(
      'LOCAL_LLM_HTTP_ERROR',
      `Local LLM HTTP ${res.status}: ${bodyText.slice(0, 200)}`,
      'La IA local devolvio un error (revisa que el modelo este cargado).',
    );
  }

  const payload = (await res.json()) as OpenAiChatResponse;
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new AppError(
      'LOCAL_LLM_EMPTY',
      `Local LLM returned invalid payload: ${payload.error?.message ?? 'no content'}`,
      'La IA local no devolvio texto valido.',
    );
  }
  return content;
}
