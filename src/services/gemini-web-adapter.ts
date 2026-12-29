import { AppError, SecurityError, ValidationError } from '../utils/errors.ts';

export interface GeminiWebHistoryEntry {
  role: 'user' | 'model';
  senderName: string | null;
  content: string;
}

export interface GeminiWebChatRequest {
  chatId: string;
  prompt: string;
  systemInstruction: string;
  groupMemory?: string | null;
  history: GeminiWebHistoryEntry[];
  metadata?: string[] | null;
}

export interface GeminiWebChatResponse {
  text: string;
  metadata: string[] | null;
}

export interface GeminiWebHealth {
  reachable: boolean;
  ready: boolean;
  error?: string;
}

export interface GeminiWebAdapter {
  sendChat(req: GeminiWebChatRequest): Promise<GeminiWebChatResponse>;
  checkHealth(): Promise<GeminiWebHealth>;
  getModelLabel?(): string;
}

const BRIDGE_REQUEST_TIMEOUT_MS = 110_000;
const BRIDGE_HEALTH_TIMEOUT_MS = 3_000;
const BRIDGE_RETRY_DELAY_MS = 400;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isTransientFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    return false;
  }
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  const causeCode = typeof cause?.code === 'string' ? cause.code : '';
  const causeMsg = typeof cause?.message === 'string' ? cause.message : '';
  if (causeCode === 'ECONNREFUSED') {
    return false;
  }
  const combined = `${err.message} ${causeCode} ${causeMsg}`;
  return /ECONNRESET|EPIPE|UND_ERR_SOCKET|ECONNABORTED|socket hang up|socket closed|other side closed|terminated/i.test(
    combined,
  );
}

/**
 * Validates that the local Gemini Web bridge URL strictly points to loopback
 * (`127.0.0.1`, `localhost`, or `[::1]`) to prevent SSRF or leaking chat data over the LAN.
 */
export function validateLoopbackBridgeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(
      'Invalid Gemini Web bridge URL',
      'La URL del puente de Gemini Web no es válida.',
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityError(
      'BRIDGE_INVALID_SCHEME',
      `Disallowed bridge scheme: ${parsed.protocol}`,
      '⚠️ Solo se permite http:// o https:// para el puente local.',
    );
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new SecurityError(
      'BRIDGE_NON_LOOPBACK',
      `Refusing non-loopback bridge host: ${parsed.hostname}`,
      '⚠️ Por seguridad, el puente de Gemini Web solo puede apuntar a 127.0.0.1 o localhost.',
    );
  }

  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * HTTP client for the local Python Gemini Web bridge (`scripts/gemini_web_bridge.py`).
 * Strictly restricted to loopback (`127.0.0.1` / `localhost` / `[::1]`) for anti-SSRF defense
 * and optionally authenticated with a per-boot `X-Mei-Bridge-Token` header.
 */
export function createGeminiWebBridgeAdapter(
  rawBaseUrl: string,
  bridgeToken?: string,
  fetchFn: typeof fetch = fetch,
): GeminiWebAdapter {
  const baseUrl = validateLoopbackBridgeUrl(rawBaseUrl);

  const authHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (bridgeToken) {
      headers['X-Mei-Bridge-Token'] = bridgeToken;
    }
    return headers;
  };

  return {
    getModelLabel(): string {
      return 'Gemini Pro Web (Opcional · Auto-Fallback Flash)';
    },

    async sendChat(req) {
      const payload = JSON.stringify({
        chat_id: req.chatId,
        prompt: req.prompt,
        system_instruction: req.systemInstruction,
        group_memory: req.groupMemory ?? null,
        history: req.history.map((h) => ({
          role: h.role,
          sender_name: h.senderName,
          content: h.content,
        })),
        metadata: req.metadata ?? null,
      });

      const doFetch = (): Promise<Response> =>
        fetchFn(`${baseUrl}/chat`, {
          method: 'POST',
          redirect: 'error',
          headers: authHeaders(),
          body: payload,
          signal: AbortSignal.timeout(BRIDGE_REQUEST_TIMEOUT_MS),
        });

      let res: Response;
      try {
        res = await doFetch();
      } catch (firstErr) {
        if (isTransientFetchError(firstErr)) {
          await new Promise((resolve) => setTimeout(resolve, BRIDGE_RETRY_DELAY_MS));
          try {
            res = await doFetch();
          } catch (retryErr) {
            throw new AppError(
              'GEMINI_WEB_UNREACHABLE',
              `Gemini Web bridge unreachable at ${baseUrl}: ${retryErr instanceof Error ? retryErr.message : 'unknown'}`,
              'No pude conectar con el puente local de Gemini Web. Revisa que `.env` tenga tus cookies y reinicia el bot.',
            );
          }
        } else {
          throw new AppError(
            'GEMINI_WEB_UNREACHABLE',
            `Gemini Web bridge unreachable at ${baseUrl}: ${firstErr instanceof Error ? firstErr.message : 'unknown'}`,
            'No pude conectar con el puente local de Gemini Web. Revisa que `.env` tenga tus cookies y reinicia el bot.',
          );
        }
      }

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const cookieHint =
          res.status === 401 || /cookie|psid|snlm0e|auth|caduc/i.test(body)
            ? ' Parece que caducaron las cookies de Gemini Web en `.env`.'
            : '';
        throw new AppError(
          'GEMINI_WEB_HTTP_ERROR',
          `Gemini Web bridge returned HTTP ${res.status}: ${body.slice(0, 240)}`,
          `El puente de Gemini Web devolvio un error (${res.status}).${cookieHint}`,
        );
      }

      const data = (await res.json()) as {
        text?: string;
        metadata?: unknown;
      };
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!text) {
        throw new AppError(
          'GEMINI_WEB_EMPTY',
          'Gemini Web bridge returned empty text',
          'Gemini Web no devolvio texto en esta respuesta. Intenta otra vez.',
        );
      }

      const metadata =
        Array.isArray(data?.metadata) && data.metadata.every((item) => typeof item === 'string')
          ? (data.metadata as string[])
          : null;

      return { text, metadata };
    },

    async checkHealth() {
      try {
        const res = await fetchFn(`${baseUrl}/health`, {
          method: 'GET',
          redirect: 'error',
          headers: bridgeToken ? { 'X-Mei-Bridge-Token': bridgeToken } : undefined,
          signal: AbortSignal.timeout(BRIDGE_HEALTH_TIMEOUT_MS),
        });
        if (!res.ok) {
          return { reachable: true, ready: false, error: `HTTP ${res.status}` };
        }
        const data = (await res.json()) as { ready?: boolean; error?: string };
        return {
          reachable: true,
          ready: Boolean(data?.ready),
          error: typeof data?.error === 'string' ? data.error : undefined,
        };
      } catch {
        return { reachable: false, ready: false };
      }
    },
  };
}
