import { AppError } from '../utils/errors.ts';
import { validateLocalLlmBaseUrl } from './local-llm-adapter.ts';

export interface GeminiWebHistoryEntry {
  role: 'user' | 'model';
  senderName: string | null;
  content: string;
}

export interface GeminiWebChatRequest {
  chatId: string;
  prompt: string;
  systemInstruction: string;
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
}

const BRIDGE_REQUEST_TIMEOUT_MS = 60_000;
const BRIDGE_HEALTH_TIMEOUT_MS = 3_000;

/**
 * HTTP client for the local Python `gemini-webapi` bridge (`scripts/gemini_web_bridge.py`).
 * Strictly restricted to loopback (`127.0.0.1` / `localhost` / `[::1]`) for anti-SSRF defense
 * and optionally authenticated with a per-boot `X-Mei-Bridge-Token` header.
 */
export function createGeminiWebBridgeAdapter(
  rawBaseUrl: string,
  bridgeToken?: string,
  fetchFn: typeof fetch = fetch,
): GeminiWebAdapter {
  const baseUrl = validateLocalLlmBaseUrl(rawBaseUrl);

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
    async sendChat(req) {
      let res: Response;
      try {
        res = await fetchFn(`${baseUrl}/chat`, {
          method: 'POST',
          redirect: 'error',
          headers: authHeaders(),
          body: JSON.stringify({
            chat_id: req.chatId,
            prompt: req.prompt,
            system_instruction: req.systemInstruction,
            history: req.history.map((h) => ({
              role: h.role,
              sender_name: h.senderName,
              content: h.content,
            })),
            metadata: req.metadata ?? null,
          }),
          signal: AbortSignal.timeout(BRIDGE_REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        throw new AppError(
          'GEMINI_WEB_UNREACHABLE',
          `Gemini Web bridge unreachable at ${baseUrl}: ${err instanceof Error ? err.message : 'unknown'}`,
          'No pude conectar con el puente de Gemini Web local. Revisa que este corriendo en tu terminal.',
        );
      }

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const cookieHint =
          res.status === 401 || /cookie|psid|snlm0e|auth/i.test(body)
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
