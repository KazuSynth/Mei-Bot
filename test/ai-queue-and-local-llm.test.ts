import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageRouter, type IncomingBotMessage } from '../src/bot/message-router.ts';
import { AiProvider } from '../src/config/config.ts';
import { BotDatabase } from '../src/db/database.ts';
import { AuthService } from '../src/security/auth-service.ts';
import { GeminiChatService } from '../src/services/gemini-service.ts';
import {
  createGeminiWebBridgeAdapter,
  type GeminiWebAdapter,
  type GeminiWebChatRequest,
} from '../src/services/gemini-web-adapter.ts';
import {
  chooseLocalMaxTokens,
  deriveOllamaOrigin,
  validateLocalLlmBaseUrl,
  type LocalChatMessage,
  type LocalLlmAdapter,
} from '../src/services/local-llm-adapter.ts';
import type { StickerService } from '../src/services/sticker-service.ts';
import type { VideoDownloaderService } from '../src/services/video-downloader.ts';
import { AiRequestQueue, QueueCancelledError } from '../src/utils/ai-queue.ts';
import { createLogger } from '../src/utils/logger.ts';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMsg(
  overrides: Partial<IncomingBotMessage> & { text: string; chatId: string; senderId: string },
): { msg: IncomingBotMessage; replies: string[] } {
  const replies: string[] = [];
  const msg: IncomingBotMessage = {
    chatId: overrides.chatId,
    senderId: overrides.senderId,
    senderPushName: overrides.senderPushName,
    isFromBotAccount: overrides.isFromBotAccount ?? false,
    isGroup: overrides.isGroup ?? false,
    isReplyToBot: overrides.isReplyToBot ?? false,
    isMentionedBot: overrides.isMentionedBot ?? false,
    botMentionTokens: overrides.botMentionTokens ?? ['5491199998888'],
    mentionedJids: overrides.mentionedJids ?? [],
    text: overrides.text,
    directMediaKind: 'none',
    quotedMediaKind: 'none',
    downloadDirectMedia: async () => null,
    downloadQuotedMedia: async () => null,
    getProfilePicture: async () => null,
    getGroupName: async () => 'Grupo Teselia',
    leaveGroup: async () => {},
    sendMessageToChat: async () => {},
    replyText: async (t) => {
      replies.push(t);
    },
    replyImage: async () => {},
    replySticker: async () => {},
    replyVideo: async () => {},
    sendTyping: async () => {},
    tryDeleteIncoming: async () => {},
  };
  return { msg, replies };
}

describe('Local LLM Adapter & Global FIFO AI Queue (Groups + DMs)', () => {
  it('enforces loopback-only URLs for local LLM and detects native Ollama origin', () => {
    assert.equal(validateLocalLlmBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
    assert.equal(validateLocalLlmBaseUrl('http://localhost:8080/v1'), 'http://localhost:8080/v1');
    assert.equal(deriveOllamaOrigin('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
    assert.equal(deriveOllamaOrigin('http://127.0.0.1:8080/v1'), null);
    assert.throws(() => validateLocalLlmBaseUrl('http://192.168.1.50:11434/v1'));
    assert.throws(() => validateLocalLlmBaseUrl('https://evil.example.com/v1'));
    assert.throws(() => validateLocalLlmBaseUrl('file:///etc/passwd'));
  });

  it('uses compact max_tokens for casual WhatsApp replies and larger budget for research queries', () => {
    assert.equal(chooseLocalMaxTokens('hola mei, cómo andas?'), 90);
    assert.equal(chooseLocalMaxTokens('investiga cómo funciona la memoria virtual en Linux'), 320);
    assert.equal(chooseLocalMaxTokens('explícame paso a paso qué es un árbol B'), 320);
  });

  it('dispatches concurrent group and DM AI requests directly without queuing or turn notices', async () => {
    const db = new BotDatabase(':memory:');
    const groupId = '1203630001@g.us';
    const dm1 = '5491111111111@s.whatsapp.net';
    const dm2 = '5491122222222@s.whatsapp.net';
    db.authorizeChat(groupId, dm1);
    db.authorizeChat(dm1, dm1);
    db.authorizeChat(dm2, dm2);
    db.registerUniqueUser(dm1, 'Kazu');
    db.registerUniqueUser(dm2, 'Sofía');

    const startedInputs: string[] = [];
    const gates = [deferred<string>(), deferred<string>()];
    let callIdx = 0;

    const fakeLocal: LocalLlmAdapter = {
      async completeChat(params) {
        const idx = callIdx++;
        const lastUser = params.messages[params.messages.length - 1]?.content ?? '';
        startedInputs.push(lastUser);
        return gates[idx]!.promise;
      },
      async checkHealth() {
        return { reachable: true, models: ['qwen2.5:1.5b'] };
      },
    };

    const auth = new AuthService({
      db,
      initialAdminNumbers: ['5491111111111'],
      onOtpGenerated: () => {},
    });
    const aiService = new GeminiChatService({
      db,
      localClient: fakeLocal,
      defaultProvider: AiProvider.Local,
      model: 'gemini-helium',
      localModel: 'qwen2.5:1.5b',
      logger: createLogger('fatal'),
    });

    const router = new MessageRouter({
      auth,
      gemini: aiService,
      stickers: {} as StickerService,
      videos: {} as VideoDownloaderService,
      logger: createLogger('fatal'),
      startedAt: Date.now(),
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    const req1 = makeMsg({
      chatId: groupId,
      senderId: dm1,
      senderPushName: 'Kazu',
      isGroup: true,
      isMentionedBot: true,
      text: '@5491199998888 primera pregunta',
    });
    const req2 = makeMsg({
      chatId: dm2,
      senderId: dm2,
      senderPushName: 'Sofía',
      isGroup: false,
      text: '.chat segunda pregunta',
    });

    const p1 = router.handleMessage(req1.msg);
    const p2 = router.handleMessage(req2.msg);
    await new Promise((r) => setImmediate(r));

    // Both requests start immediately in parallel with ZERO queue/turno notices
    assert.deepEqual(startedInputs, [
      'Kazu dice: primera pregunta',
      'Sofía dice: segunda pregunta',
    ]);
    assert.equal(req1.replies.length, 0);
    assert.equal(req2.replies.length, 0);

    gates[1]!.resolve('Respuesta 2');
    await p2;
    assert.equal(req2.replies[0], 'Respuesta 2');

    gates[0]!.resolve('Respuesta 1');
    await p1;
    assert.equal(req1.replies[0], 'Respuesta 1');

    db.close();
  });

  it('cancels pending queued tasks cleanly when admin runs .iaoff', async () => {
    const queue = new AiRequestQueue();
    const firstGate = deferred<string>();

    const p1 = queue.enqueue({
      senderKey: 'u1',
      run: () => firstGate.promise,
    });
    const p2 = queue.enqueue({
      senderKey: 'u2',
      run: async () => 'should-not-run',
    });

    assert.equal(queue.clearPending(), 1);
    await assert.rejects(() => p2, QueueCancelledError);

    firstGate.resolve('done');
    assert.equal(await p1, 'done');
  });

  it('persists Gemini Web session metadata across turns, respects loopback-only URL, and resets on .newchat', async () => {
    assert.throws(() => createGeminiWebBridgeAdapter('https://evil.example.com'));
    assert.throws(() => createGeminiWebBridgeAdapter('http://192.168.1.10:8085'));

    const db = new BotDatabase(':memory:');
    const seenRequests: GeminiWebChatRequest[] = [];
    let turn = 0;

    const fakeWeb: GeminiWebAdapter = {
      async sendChat(req) {
        seenRequests.push(req);
        turn += 1;
        return {
          text: `Mei dice: Que onda, turno ${turn} ✨`,
          metadata: ['cid_1', `rid_${turn}`, `rcid_${turn}`],
        };
      },
      async checkHealth() {
        return { reachable: true, ready: true };
      },
    };

    const service = new GeminiChatService({
      db,
      webClient: fakeWeb,
      defaultProvider: AiProvider.GeminiWeb,
      model: 'gemini-helium',
      logger: createLogger('fatal'),
    });

    const groupId = '12036300077@g.us';
    db.registerUniqueUser('5491111111111', 'Kazu');
    db.registerUniqueUser('5491122222222', 'Sofia');

    assert.equal(service.getActiveProvider(), AiProvider.GeminiWeb);

    // Ambient group message recorded before first turn
    service.recordAmbientMessage(groupId, 'ando jugando pokemon', {
      userId: '5491111111111',
      isGroup: true,
    });

    // Turn 1 -> no metadata yet, receives ambient history, strips emojis & "Mei dice:" prefix
    const r1 = await service.sendMessage(groupId, 'que onda mei', {
      userId: '5491111111111',
      isGroup: true,
    });
    assert.equal(r1, 'Que onda, turno 1');
    assert.equal(seenRequests[0]?.metadata, null);
    assert.equal(seenRequests[0]?.prompt, 'Kazu dice: que onda mei');
    assert.equal(seenRequests[0]?.history.some((h) => h.senderName === 'Kazu' && h.content.includes('pokemon')), true);

    // Turn 2 (different user in same group) -> restores persisted metadata from SQLite!
    const r2 = await service.sendMessage(groupId, 'y yo que opino', {
      userId: '5491122222222',
      isGroup: true,
    });
    assert.equal(r2, 'Que onda, turno 2');
    assert.deepEqual(seenRequests[1]?.metadata, ['cid_1', 'rid_1', 'rcid_1']);
    assert.equal(seenRequests[1]?.prompt, 'Sofia dice: y yo que opino');

    // .newchat clears persisted metadata & history
    service.startNewChat(groupId);
    const r3 = await service.sendMessage(groupId, 'tema nuevo', {
      userId: '5491111111111',
    });
    assert.equal(r3, 'Que onda, turno 3');
    assert.equal(seenRequests[2]?.metadata, null);
    assert.equal(seenRequests[2]?.history.length, 0);

    db.close();
  });
});
