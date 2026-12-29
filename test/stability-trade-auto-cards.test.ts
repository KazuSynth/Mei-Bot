import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import { MessageRouter, type IncomingBotMessage } from '../src/bot/message-router.ts';
import { BotDatabase } from '../src/db/database.ts';
import { AuthService } from '../src/security/auth-service.ts';
import { TempSandbox } from '../src/security/temp-sandbox.ts';
import type { DnsResolver } from '../src/security/url-validator.ts';
import { AutomationService } from '../src/services/automation-service.ts';
import {
  formatCardInspectCaption,
  formatCardRollCaption,
  formatInventoryMessage,
  formatTradeProposalMessage,
  frameCardImageWithRarity,
} from '../src/services/card-formatter.ts';
import { GachaRarity, GachaService, MEI_BOT_PLAYER_ID } from '../src/services/gacha-service.ts';
import { GeminiChatService } from '../src/services/gemini-service.ts';
import { createGeminiWebBridgeAdapter } from '../src/services/gemini-web-adapter.ts';
import { inferFallbackActionsFromPrompt, parseMeiAiActions } from '../src/services/mei-actions.ts';
import { sanitizeLlmOutput } from '../src/services/mei-persona.ts';
import type { StickerService } from '../src/services/sticker-service.ts';
import type { VideoDownloaderService } from '../src/services/video-downloader.ts';
import { createLogger } from '../src/utils/logger.ts';

const PUBLIC_DNS: DnsResolver = async () => [{ address: '104.18.20.10', family: 4 }];
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createTinySolidPng(width = 16, height = 16): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      raw[rowStart + 1 + x * 3] = 0x3b;
      raw[rowStart + 1 + x * 3 + 1] = 0x82;
      raw[rowStart + 1 + x * 3 + 2] = 0xf6;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createMockMsg(
  overrides: Partial<IncomingBotMessage> & { chatId: string; senderId: string; text: string },
) {
  const replies: string[] = [];
  const chatSends: Array<{ chatId: string; text: string }> = [];

  const msg: IncomingBotMessage = {
    isFromBotAccount: false,
    isGroup: overrides.chatId.endsWith('@g.us'),
    isReplyToBot: false,
    isMentionedBot: false,
    botMentionTokens: ['5491199998888'],
    mentionedJids: [],
    directMediaKind: 'none',
    quotedMediaKind: 'none',
    downloadDirectMedia: async () => null,
    downloadQuotedMedia: async () => null,
    getProfilePicture: async () => null,
    getGroupName: async () => 'Grupo Test',
    leaveGroup: async () => {},
    isBotGroupAdmin: async () => true,
    kickGroupParticipant: async () => ({ ok: true }),
    addGroupParticipant: async () => ({ ok: true, status: '200' }),
    sendMessageToChat: async (cid, text) => {
      chatSends.push({ chatId: cid, text });
    },
    replyText: async (text) => {
      replies.push(text);
    },
    replyImage: async (_img, caption) => {
      replies.push(caption);
      return 'IMG_1';
    },
    replySticker: async () => {},
    replyVideo: async () => {},
    sendTyping: async () => {},
    tryDeleteIncoming: async () => {},
    ...overrides,
  };

  return { msg, replies, chatSends };
}

function createRouterHarness(aiReply: string) {
  const db = new BotDatabase(':memory:');
  const now = 1_700_000_000_000;
  const groupId = '12036399901@g.us';
  const alicePhone = '5491111111111';
  const bobPhone = '5491122222222';

  db.authorizeChat(groupId, `${alicePhone}@s.whatsapp.net`);
  db.registerUniqueUser(alicePhone, 'Alice', now);
  db.registerUniqueUser(bobPhone, 'Bob', now);

  const auth = new AuthService({
    db,
    initialAdminNumbers: [alicePhone],
    onOtpGenerated: () => {},
  });

  const automation = new AutomationService({ db, logger: createLogger('fatal'), now: () => now });

  const gacha = new GachaService({
    db,
    dnsResolver: PUBLIC_DNS,
    fetchFn: (async () => new Response('not found', { status: 404 })) as typeof fetch,
    logger: createLogger('fatal'),
    now: () => now,
  });

  const gemini = new GeminiChatService({
    db,
    webClient: {
      async sendChat() {
        return { text: aiReply, metadata: null };
      },
      async checkHealth() {
        return { reachable: true, ready: true };
      },
    },
    logger: createLogger('fatal'),
    now: () => now,
  });

  const router = new MessageRouter({
    auth,
    gemini,
    gacha,
    automation,
    stickers: {
      createSticker: async () => Buffer.alloc(0),
      createAudioSticker: async () => Buffer.alloc(0),
    } as unknown as StickerService,
    videos: {
      download: async () => {
        throw new Error('unused');
      },
    } as unknown as VideoDownloaderService,
    logger: createLogger('fatal'),
    startedAt: now,
    getBinariesStatus: () => ({
      ffmpeg: { available: true, version: 'ok' },
      ffprobe: { available: true, version: 'ok' },
      ytDlp: { available: true, version: 'ok' },
    }),
  });

  return { db, gacha, automation, router, groupId, alicePhone, bobPhone, now };
}

function seedCardToPlayer(
  db: BotDatabase,
  chatId: string,
  ownerPhone: string,
  opts: { characterId: number; name: string; animeTitle: string; rarity: GachaRarity; favorites: number; value: number },
) {
  const now = 1_700_000_000_000;
  db.upsertGachaCardCache({
    malId: opts.characterId,
    name: opts.name,
    animeTitle: opts.animeTitle,
    imageUrl: `https://s4.anilist.co/file/anilistcdn/character/large/b${opts.characterId}.jpg`,
    rarity: opts.rarity,
    favorites: opts.favorites,
    value: opts.value,
    cachedAt: now,
  });
  db.claimGachaCardAtomically({
    userPhone: ownerPhone,
    malId: opts.characterId,
    chatId,
    claimCooldownMs: 0,
    maxRolls: 10,
    now,
    canClaimDrop: () => true,
    markDropClaimed: () => {},
  });
}

describe('MEI-001: AI stability (bridge retry & clean truncation)', () => {
  it('retries once on transient ECONNRESET and succeeds on the second attempt', async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('socket hang up ECONNRESET');
        (err as { code?: string }).code = 'ECONNRESET';
        throw err;
      }
      return new Response(JSON.stringify({ text: 'Listo, conectado.', metadata: ['m1'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const adapter = createGeminiWebBridgeAdapter('http://127.0.0.1:8787', 'secret-token', fakeFetch);
    const res = await adapter.sendChat({
      chatId: '123@g.us',
      prompt: 'hola',
      systemInstruction: 'sys',
      history: [],
    });

    assert.equal(attempts, 2);
    assert.equal(res.text, 'Listo, conectado.');
    assert.deepEqual(res.metadata, ['m1']);
  });

  it('does NOT retry on AbortError', async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = async () => {
      attempts += 1;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };

    const adapter = createGeminiWebBridgeAdapter('http://127.0.0.1:8787', undefined, fakeFetch);
    await assert.rejects(
      () =>
        adapter.sendChat({
          chatId: '123@g.us',
          prompt: 'hola',
          systemInstruction: 'sys',
          history: [],
        }),
      (err: unknown) => err instanceof Error && /unreachable/i.test(err.message),
    );
    assert.equal(attempts, 1);
  });

  it('truncates oversized LLM output cleanly at sentence boundary instead of mid-word', () => {
    const sentence = 'Esta es una oracion completa de prueba para verificar el corte limpio.';
    const longText = Array.from({ length: 70 }, () => sentence).join(' ');
    assert.ok(longText.length > 3800);

    const out = sanitizeLlmOutput(longText);
    assert.ok(out.length <= 3800);
    assert.ok(out.endsWith('…_(recortado)_'));
    const body = out.slice(0, out.indexOf('\n\n…_(recortado)_'));
    assert.ok(body.endsWith('.'), `expected sentence boundary before suffix, got tail: ${body.slice(-20)}`);
  });

  it('truncates oversized single-sentence text at a word boundary instead of mid-word', () => {
    const words = Array.from({ length: 700 }, (_, i) => `palabra${i}`).join(' ');
    assert.ok(words.length > 3800);

    const out = sanitizeLlmOutput(words);
    assert.ok(out.length <= 3800);
    assert.ok(out.endsWith('…_(recortado)_'));
    const body = out.slice(0, out.indexOf('\n\n…_(recortado)_'));
    assert.match(body, /palabra\d+$/);
  });
});

describe('MEI-002: trades, auto tasks & AI actions', () => {
  it('strips truncated/unclosed [[ACTION:USER_TRADE:foo tag cleanly at end of reply', () => {
    const parsed = parseMeiAiActions('Claro, ya te armo el cambio [[ACTION:USER_TRADE:foo');
    assert.equal(parsed.text, 'Claro, ya te armo el cambio');
    assert.deepEqual(parsed.actions, []);
  });

  it('parses ADMIN_BAN with |, :, and whitespace without breaking JIDs containing :', () => {
    const pipeParsed = parseMeiAiActions('listo [[ACTION:ADMIN_BAN:5491111111111|30m]]');
    assert.deepEqual(pipeParsed.actions, [
      { type: 'admin_ban', target: '5491111111111', duration: '30m' },
    ]);

    const colonParsed = parseMeiAiActions('listo [[ACTION:ADMIN_BAN:Juan:15m]]');
    assert.deepEqual(colonParsed.actions, [
      { type: 'admin_ban', target: 'Juan', duration: '15m' },
    ]);

    const wsParsed = parseMeiAiActions('listo [[ACTION:ADMIN_BAN:5491111111111:12@s.whatsapp.net 1h]]');
    assert.deepEqual(wsParsed.actions, [
      { type: 'admin_ban', target: '5491111111111:12@s.whatsapp.net', duration: '1h' },
    ]);
  });

  it('inferFallbackActionsFromPrompt detects cancel_autos, list_autos, user_accept, and auto_periodic', () => {
    assert.deepEqual(
      inferFallbackActionsFromPrompt({ prompt: 'para mis autos', hasMedia: false, extractedUrl: null }),
      [{ type: 'cancel_autos' }],
    );
    assert.deepEqual(
      inferFallbackActionsFromPrompt({ prompt: 'muestra mis automatizaciones', hasMedia: false, extractedUrl: null }),
      [{ type: 'list_autos' }],
    );
    assert.deepEqual(
      inferFallbackActionsFromPrompt({ prompt: 'acepto el trade', hasMedia: false, extractedUrl: null }),
      [{ type: 'user_accept' }],
    );
    assert.deepEqual(
      inferFallbackActionsFromPrompt({
        prompt: 'recuerdame cada 2h tomar agua',
        hasMedia: false,
        extractedUrl: null,
      }),
      [{ type: 'auto_periodic', interval: '2h', duration: 'siempre', message: 'tomar agua' }],
    );
  });

  it('resolves OTHER registered user for user_trade even when @Mei is mentioned', async () => {
    const h = createRouterHarness(
      'Listo, propongo el intercambio. [[ACTION:USER_TRADE:Bob|Saber|Rin]]',
    );
    seedCardToPlayer(h.db, h.groupId, h.alicePhone, {
      characterId: 497,
      name: 'Saber',
      animeTitle: 'Fate',
      rarity: GachaRarity.Epico,
      favorites: 5000,
      value: 500,
    });
    seedCardToPlayer(h.db, h.groupId, h.bobPhone, {
      characterId: 498,
      name: 'Rin',
      animeTitle: 'Fate',
      rarity: GachaRarity.Epico,
      favorites: 4800,
      value: 480,
    });
    seedCardToPlayer(h.db, h.groupId, MEI_BOT_PLAYER_ID, {
      characterId: 499,
      name: 'Rin',
      animeTitle: 'Fate',
      rarity: GachaRarity.Epico,
      favorites: 4800,
      value: 480,
    });

    const { msg, replies } = createMockMsg({
      chatId: h.groupId,
      senderId: `${h.alicePhone}@s.whatsapp.net`,
      text: '@Mei propone un trade a Bob por mi Saber a cambio de su Rin',
      isMentionedBot: true,
    });
    await h.router.handleMessage(msg);

    const pendingBob = h.gacha.getPendingTradeFor(h.groupId, h.bobPhone);
    const pendingMei = h.gacha.getPendingTradeFor(h.groupId, MEI_BOT_PLAYER_ID);
    assert.ok(pendingBob, 'expected pending trade targeting Bob');
    assert.equal(pendingBob.targetPhone, h.bobPhone);
    assert.equal(pendingMei, null, 'trade must NOT target MEI_BOT_PLAYER_ID');
    assert.ok(replies.some((r) => r.includes('Bob') && r.includes('Propuesta de intercambio')));
  });

  it('resolves speaker as partner for mei_trade with partner: "yo"', async () => {
    const h = createRouterHarness('Hecho, te propongo cambio. [[ACTION:MEI_TRADE:yo|Gojo|Saber]]');
    seedCardToPlayer(h.db, h.groupId, MEI_BOT_PLAYER_ID, {
      characterId: 127691,
      name: 'Gojo',
      animeTitle: 'JJK',
      rarity: GachaRarity.Legendario,
      favorites: 40000,
      value: 1500,
    });
    seedCardToPlayer(h.db, h.groupId, h.alicePhone, {
      characterId: 497,
      name: 'Saber',
      animeTitle: 'Fate',
      rarity: GachaRarity.Epico,
      favorites: 5000,
      value: 500,
    });

    const { msg, replies } = createMockMsg({
      chatId: h.groupId,
      senderId: `${h.alicePhone}@s.whatsapp.net`,
      text: '@Mei cambia tu Gojo por mi Saber',
      isMentionedBot: true,
    });
    await h.router.handleMessage(msg);

    const pendingAlice = h.gacha.getPendingTradeFor(h.groupId, h.alicePhone);
    assert.ok(pendingAlice, 'expected pending trade targeting speaker Alice');
    assert.equal(pendingAlice.proposerPhone, MEI_BOT_PLAYER_ID);
    assert.equal(pendingAlice.targetPhone, h.alicePhone);
    assert.ok(replies.some((r) => r.includes('Propuesta de intercambio') && r.includes('Alice')));
  });

  it('handles direct .auto tiradas, .auto cd, .auto cada, and .auto parar commands', async () => {
    const h = createRouterHarness('ok');
    const sender = `${h.alicePhone}@s.whatsapp.net`;

    const r1 = createMockMsg({ chatId: h.groupId, senderId: sender, text: '.auto tiradas 7d reclamar' });
    await h.router.handleMessage(r1.msg);
    assert.ok(r1.replies.some((r) => /tirar[eé] tus 3 cartas/i.test(r) && /reclamar[eé]/i.test(r)));

    const r2 = createMockMsg({ chatId: h.groupId, senderId: sender, text: '.auto cd siempre' });
    await h.router.handleMessage(r2.msg);
    assert.ok(r2.replies.some((r) => /cd|cooldown|tiradas/i.test(r)));

    const r3 = createMockMsg({ chatId: h.groupId, senderId: sender, text: '.auto cada 2h tomar agua' });
    await h.router.handleMessage(r3.msg);
    assert.ok(r3.replies.some((r) => /tomar agua/i.test(r)));

    const activeBefore = h.automation.listUserAutomations({ chatId: h.groupId, ownerUserId: h.alicePhone });
    assert.equal(activeBefore.length, 3);

    const r4 = createMockMsg({ chatId: h.groupId, senderId: sender, text: '.auto parar' });
    await h.router.handleMessage(r4.msg);
    assert.ok(r4.replies.some((r) => /3/.test(r) && /desactiv/i.test(r)));

    const activeAfter = h.automation.listUserAutomations({ chatId: h.groupId, ownerUserId: h.alicePhone });
    assert.equal(activeAfter.length, 0);
  });
});

describe('MEI-003: card formatter redesign & ffmpeg rarity framing', () => {
  const sampleCard = {
    name: 'Satoru Gojou',
    animeTitle: 'Jujutsu Kaisen',
    rarity: GachaRarity.Legendario,
    favorites: 40000,
    value: 1500,
  };

  it('formats roll, inspect, inventory (with rarity breakdown bar), and trade captions with stars', () => {
    const roll = formatCardRollCaption({
      card: sampleCard,
      rollerName: 'Alice',
      rollIndex: 1,
      totalRolls: 3,
      rollsLeft: 7,
      nextResetInMs: 60 * 60 * 1000,
    });
    assert.ok(roll.includes('╔══'));
    assert.ok(roll.includes('★★★★☆'));
    assert.ok(roll.includes('Satoru Gojou'));
    assert.ok(roll.includes('Jujutsu Kaisen'));
    assert.ok(roll.includes('1/3'));

    const inspect = formatCardInspectCaption({
      card: sampleCard,
      slot: 2,
      ownerName: 'Alice',
    });
    assert.ok(inspect.includes('╔══'));
    assert.ok(inspect.includes('★★★★☆'));
    assert.ok(inspect.includes('#2'));
    assert.ok(inspect.includes('Alice'));

    const inv = formatInventoryMessage({
      ownerName: 'Alice',
      totalCards: 2,
      coins: 2000,
      items: [
        { slot: 1, card: sampleCard },
        {
          slot: 2,
          card: {
            name: 'Mob',
            animeTitle: 'Mob Psycho 100',
            rarity: GachaRarity.Comun,
            favorites: 120,
            value: 50,
          },
        },
      ],
    });
    assert.ok(inv.includes('╔══'));
    assert.ok(inv.includes('·'));
    assert.ok(inv.includes('Satoru Gojou'));
    assert.ok(inv.includes('Mob'));
    // Rarity breakdown bar shows counts separated by middle dot
    assert.match(inv, /1\s*·\s*.*1/);

    const trade = formatTradeProposalMessage({
      proposerName: 'Alice',
      targetName: 'Bob',
      proposerCard: sampleCard,
      targetCard: {
        name: 'Saber',
        animeTitle: 'Fate',
        rarity: GachaRarity.Mitico,
        favorites: 50000,
        value: 3000,
      },
      proposerSlot: 1,
      targetSlot: 3,
    });
    assert.ok(trade.includes('╔══'));
    assert.ok(trade.includes('★★★★☆'));
    assert.ok(trade.includes('★★★★★'));
    assert.ok(trade.includes('⇅'));
    assert.ok(trade.includes('Bob'));
  });

  it('frameCardImageWithRarity returns original buffer for missing sandbox or mock bytes, and frames real PNG via ffmpeg', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'mei-card-frame-test-'));
    try {
      const sandbox = new TempSandbox(join(rootDir, 'tmp'));

      // Missing sandbox -> unchanged
      const png = createTinySolidPng(24, 24);
      const noSandbox = await frameCardImageWithRarity(png, GachaRarity.Raro);
      assert.equal(noSandbox, png);

      // Fake/mock bytes -> unchanged
      const fakeOut = await frameCardImageWithRarity(FAKE_JPEG, GachaRarity.Epico, sandbox);
      assert.equal(fakeOut, FAKE_JPEG);

      // Real tiny PNG + TempSandbox -> valid JPEG framed image larger than source
      const framed = await frameCardImageWithRarity(png, GachaRarity.Mitico, sandbox);
      assert.notEqual(framed, png);
      assert.ok(framed.length > png.length, `expected framed (${framed.length}) > source (${png.length})`);
      assert.equal(framed[0], 0xff);
      assert.equal(framed[1], 0xd8);
      assert.equal(framed[2], 0xff);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
