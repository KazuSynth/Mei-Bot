import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageRouter, type IncomingBotMessage } from '../src/bot/message-router.ts';
import { BotDatabase } from '../src/db/database.ts';
import { AuthService } from '../src/security/auth-service.ts';
import type { DnsResolver } from '../src/security/url-validator.ts';
import {
  calculateRarityFromFavorites,
  GACHA_CLAIM_COOLDOWN_MS,
  GACHA_DROP_EXPIRY_MS,
  GACHA_ROLL_WINDOW_MS,
  GACHA_ROLLER_PROTECTION_MS,
  GACHA_SALE_EXPIRY_MS,
  GACHA_TRADE_EXPIRY_MS,
  GachaRarity,
  GachaService,
  getMaxPlayerSalePrice,
  parseRarityFilter,
  validateMalImageUrl,
} from '../src/services/gacha-service.ts';
import { GeminiChatService } from '../src/services/gemini-service.ts';
import type { StickerService } from '../src/services/sticker-service.ts';
import type { VideoDownloaderService } from '../src/services/video-downloader.ts';
import { createLogger } from '../src/utils/logger.ts';

const PUBLIC_DNS: DnsResolver = async () => [{ address: '104.18.20.10', family: 4 }];
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function createFakeJikanFetch(): typeof fetch {
  const sampleCharacters = [
    {
      mal_id: 417,
      name: 'Lelouch Lamperouge',
      favorites: 175_000,
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/characters/8/406163.jpg' } },
    },
    {
      mal_id: 45627,
      name: 'Levi',
      favorites: 42_000,
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/characters/2/241413.jpg' } },
    },
    {
      mal_id: 71,
      name: 'Edward Elric',
      favorites: 9_500,
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/characters/9/72533.jpg' } },
    },
    {
      mal_id: 1001,
      name: 'Kagome Higurashi',
      favorites: 1_200,
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/characters/1/1001.jpg' } },
    },
    {
      mal_id: 9999,
      name: 'Mob Character',
      favorites: 120,
      images: { jpg: { image_url: 'https://cdn.myanimelist.net/images/characters/1/9999.jpg' } },
    },
  ];

  return (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith('https://api.jikan.moe/v4/top/characters')) {
      return new Response(JSON.stringify({ data: sampleCharacters }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.startsWith('https://api.jikan.moe/v4/characters/')) {
      const idMatch = /\/characters\/(\d+)\/full/.exec(url);
      const id = Number.parseInt(idMatch?.[1] ?? '0', 10);
      const titleMap: Record<number, string> = {
        417: 'Code Geass: Hangyaku no Lelouch',
        45627: 'Shingeki no Kyojin',
        71: 'Fullmetal Alchemist: Brotherhood',
        1001: 'InuYasha',
        9999: 'Anime Test',
      };
      return new Response(
        JSON.stringify({
          data: {
            anime: [{ anime: { title: titleMap[id] ?? 'Anime Desconocido' } }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    if (url.startsWith('https://cdn.myanimelist.net/')) {
      return new Response(FAKE_JPEG, {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': String(FAKE_JPEG.length) },
      });
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;
}

function createMockRouterMessage(
  overrides: Partial<IncomingBotMessage> & { text: string; chatId: string; senderId: string },
  sentIdCounter: { value: number },
): {
  msg: IncomingBotMessage;
  replies: string[];
  images: Array<{ id: string; image: Buffer; caption: string }>;
} {
  const replies: string[] = [];
  const images: Array<{ id: string; image: Buffer; caption: string }> = [];

  const msg: IncomingBotMessage = {
    chatId: overrides.chatId,
    senderId: overrides.senderId,
    senderAltId: overrides.senderAltId,
    senderPushName: overrides.senderPushName,
    isFromBotAccount: false,
    isGroup: overrides.isGroup ?? true,
    isReplyToBot: overrides.isReplyToBot ?? false,
    isMentionedBot: overrides.isMentionedBot ?? false,
    botMentionTokens: ['5491199998888'],
    mentionedJids: overrides.mentionedJids ?? [],
    quotedSenderId: overrides.quotedSenderId,
    quotedMessageId: overrides.quotedMessageId,
    text: overrides.text,
    directMediaKind: 'none',
    quotedMediaKind: 'none',
    downloadDirectMedia: async () => null,
    downloadQuotedMedia: async () => null,
    getProfilePicture: async () => null,
    getGroupName: async () => 'Grupo Teselia',
    resolveGroupParticipantPhone: overrides.resolveGroupParticipantPhone,
    leaveGroup: async () => {},
    sendMessageToChat: async () => {},
    replyText: async (t) => {
      replies.push(t);
    },
    replyImage: async (image, caption) => {
      sentIdCounter.value += 1;
      const id = `CARD_MSG_${sentIdCounter.value}`;
      images.push({ id, image, caption });
      return id;
    },
    replySticker: async () => {},
    replyVideo: async () => {},
    sendTyping: async () => {},
    tryDeleteIncoming: async () => {},
  };

  return { msg, replies, images };
}

describe('Anime Gacha Card Collectible System', () => {
  it('calculates rarity, emoji, and coin value accurately from MAL favorites', () => {
    assert.deepEqual(calculateRarityFromFavorites(0), {
      key: GachaRarity.Comun,
      label: 'Común',
      emoji: '⚪',
      value: 50,
    });
    assert.deepEqual(calculateRarityFromFavorites(499), {
      key: GachaRarity.Comun,
      label: 'Común',
      emoji: '⚪',
      value: 50,
    });
    assert.deepEqual(calculateRarityFromFavorites(500), {
      key: GachaRarity.Raro,
      label: 'Raro',
      emoji: '🔵',
      value: 150,
    });
    assert.deepEqual(calculateRarityFromFavorites(2_999), {
      key: GachaRarity.Raro,
      label: 'Raro',
      emoji: '🔵',
      value: 150,
    });
    assert.deepEqual(calculateRarityFromFavorites(3_000), {
      key: GachaRarity.Epico,
      label: 'Épico',
      emoji: '🟣',
      value: 400,
    });
    assert.deepEqual(calculateRarityFromFavorites(14_999), {
      key: GachaRarity.Epico,
      label: 'Épico',
      emoji: '🟣',
      value: 400,
    });
    assert.deepEqual(calculateRarityFromFavorites(15_000), {
      key: GachaRarity.Legendario,
      label: 'Legendario',
      emoji: '🟡',
      value: 1000,
    });
    assert.deepEqual(calculateRarityFromFavorites(49_999), {
      key: GachaRarity.Legendario,
      label: 'Legendario',
      emoji: '🟡',
      value: 1000,
    });
    assert.deepEqual(calculateRarityFromFavorites(50_000), {
      key: GachaRarity.Mitico,
      label: 'Mítico',
      emoji: '🔴',
      value: 2500,
    });

    assert.equal(parseRarityFilter('común'), GachaRarity.Comun);
    assert.equal(parseRarityFilter('EPICO'), GachaRarity.Epico);
    assert.equal(parseRarityFilter('legendario'), GachaRarity.Legendario);
    assert.equal(parseRarityFilter('mitico'), GachaRarity.Mitico);
    assert.equal(parseRarityFilter('inventada'), null);
  });

  it('enforces strict anti-SSRF validation on cdn.myanimelist.net image URLs', async () => {
    const valid = await validateMalImageUrl(
      'https://cdn.myanimelist.net/images/characters/8/406163.jpg',
      PUBLIC_DNS,
    );
    assert.equal(valid, 'https://cdn.myanimelist.net/images/characters/8/406163.jpg');

    // Non-HTTPS, spoofed domain, credentials, non-443 port, raw IP -> all rejected
    await assert.rejects(() =>
      validateMalImageUrl('http://cdn.myanimelist.net/images/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateMalImageUrl('https://cdn.myanimelist.net.evil.com/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateMalImageUrl('https://evil.example.com/images/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateMalImageUrl('https://user:pass@cdn.myanimelist.net/images/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateMalImageUrl('https://cdn.myanimelist.net:8443/images/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() => validateMalImageUrl('https://127.0.0.1/a.jpg', PUBLIC_DNS));

    // Private/loopback DNS rebinding -> rejected
    await assert.rejects(() =>
      validateMalImageUrl('https://cdn.myanimelist.net/images/a.jpg', async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
    );
    await assert.rejects(() =>
      validateMalImageUrl('https://cdn.myanimelist.net/images/a.jpg', async () => [
        { address: '::ffff:10.0.0.1', family: 6 },
      ]),
    );
  });

  it('enforces 3 rolls / 15m limit, 1 claim / 30m cooldown, 15s roller protection, 2m expiry, and atomic concurrent claims', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    let pickCounter = 0;

    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: createFakeJikanFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      jikanMinIntervalMs: 0,
      randomIntFn: (min, max) => {
        pickCounter += 1;
        return min + (pickCounter % (max - min));
      },
    });

    const userA = '5491111111111';
    const userB = '5491122222222';
    const userC = '5491133333333';
    const groupId = '12036300099@g.us';

    // 1) User A performs 3 rolls -> all succeed, 4th roll is blocked until 15m reset
    const rolledCards = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await gacha.rollCard(userA);
      assert.equal(res.status, 'rolled');
      assert.equal(res.rollsLeft, 2 - i);
      assert.equal(res.imageBuffer.length, FAKE_JPEG.length);
      rolledCards.push(res.card);
    }

    const fourth = await gacha.rollCard(userA);
    assert.equal(fourth.status, 'no_rolls');
    assert.equal(fourth.nextResetInMs > 0, true);

    // 2) Register drop #1 rolled by User A -> within first 15s, User B is blocked by roller protection
    gacha.registerActiveDrop({
      messageId: 'DROP_1',
      chatId: groupId,
      card: rolledCards[0]!,
      rollerPhone: userA,
    });

    const earlySnipe = gacha.claimDrop({
      messageId: 'DROP_1',
      chatId: groupId,
      claimerPhone: userB,
    });
    assert.equal(earlySnipe.status, 'roller_protected');

    // After 15 seconds pass, User B and User C race to claim DROP_1 concurrently -> strictly ONE wins!
    now += GACHA_ROLLER_PROTECTION_MS + 1000;
    const [race1, race2] = await Promise.all([
      Promise.resolve().then(() =>
        gacha.claimDrop({ messageId: 'DROP_1', chatId: groupId, claimerPhone: userB }),
      ),
      Promise.resolve().then(() =>
        gacha.claimDrop({ messageId: 'DROP_1', chatId: groupId, claimerPhone: userC }),
      ),
    ]);

    const outcomes = [race1.status, race2.status].sort();
    assert.deepEqual(outcomes, ['already_claimed', 'claimed']);
    const winner = race1.status === 'claimed' ? userB : userC;
    const loser = winner === userB ? userC : userB;
    assert.equal(db.listUserCards(winner).length, 1);
    assert.equal(db.listUserCards(loser).length, 0);

    // 3) Winner tries to claim a second drop immediately -> blocked by 1 claim / 3h cooldown
    gacha.registerActiveDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      card: rolledCards[1]!,
      rollerPhone: winner,
    });
    const secondClaim = gacha.claimDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      claimerPhone: winner,
    });
    assert.equal(secondClaim.status, 'cooldown');

    // 4) Drop expires after 2 minutes without claim
    now += GACHA_DROP_EXPIRY_MS + 1000;
    const expiredClaim = gacha.claimDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      claimerPhone: loser,
    });
    assert.equal(expiredClaim.status, 'expired');

    // 5) After 30m pass, User A's 3 rolls recharge (15m) AND winner's claim cooldown resets (30m)!
    now += Math.max(GACHA_ROLL_WINDOW_MS, GACHA_CLAIM_COOLDOWN_MS);
    const rechargedRoll = await gacha.rollCard(userA);
    assert.equal(rechargedRoll.status, 'rolled');
    assert.equal(rechargedRoll.rollsLeft, 2);

    gacha.registerActiveDrop({
      messageId: 'DROP_3',
      chatId: groupId,
      card: rechargedRoll.card,
      rollerPhone: winner,
    });
    const rechargedClaim = gacha.claimDrop({
      messageId: 'DROP_3',
      chatId: groupId,
      claimerPhone: winner,
    });
    assert.equal(rechargedClaim.status, 'claimed');
    assert.equal(db.listUserCards(winner).length, 2);

    db.close();
  });

  it('routes .r, .c, .inv [rareza], .card, .vender, .trade and .aceptar end-to-end for registered users', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const sentIdCounter = { value: 0 };
    const groupId = '12036300055@g.us';
    const userAPhone = '5491111111111';
    const userAJid = `${userAPhone}@s.whatsapp.net`;
    const userBPhone = '5491122222222';
    const userBJid = `${userBPhone}@s.whatsapp.net`;
    const userBLid = '88776655@lid';

    db.authorizeChat(groupId, userAJid);
    db.registerUniqueUser(userAPhone, 'Kazu', now);
    db.registerUniqueUser(userBPhone, 'Sofia', now);

    // Pre-seed two distinct cached cards (Mítico & Legendario)
    db.upsertGachaCardsBatch([
      {
        malId: 417,
        name: 'Lelouch Lamperouge',
        animeTitle: 'Code Geass',
        imageUrl: 'https://cdn.myanimelist.net/images/characters/8/406163.jpg',
        favorites: 175_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
      {
        malId: 45627,
        name: 'Levi',
        animeTitle: 'Shingeki no Kyojin',
        imageUrl: 'https://cdn.myanimelist.net/images/characters/2/241413.jpg',
        favorites: 42_000,
        rarity: GachaRarity.Legendario,
        value: 1000,
        cachedAt: now,
      },
    ]);

    let pickIndex = 0;
    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: createFakeJikanFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      jikanMinIntervalMs: 0,
      randomIntFn: (min, max) => {
        // First roll -> index 0 (Lelouch), second roll -> index 1 (Levi)
        const idx = pickIndex;
        pickIndex += 1;
        return min + (idx % (max - min));
      },
    });

    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gemini = new GeminiChatService({
      db,
      client: { async createInteraction() { return { id: 'x', output_text: 'ok' }; } },
      model: 'gemini-helium',
      logger: createLogger('fatal'),
      now: () => now,
    });

    const router = new MessageRouter({
      auth,
      gemini,
      stickers: {} as StickerService,
      videos: {} as VideoDownloaderService,
      gacha,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // 0) Unregistered user cannot roll with `.r`
    const unregRoll = createMockRouterMessage(
      { chatId: groupId, senderId: '5491199990000@s.whatsapp.net', text: '.r' },
      sentIdCounter,
    );
    await router.handleMessage(unregRoll.msg);
    assert.equal(unregRoll.images.length, 0);
    assert.equal(unregRoll.replies[0]?.includes('.user'), true);

    // 1) User A rolls `.r` and claims `.c`
    const rollA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.r' },
      sentIdCounter,
    );
    await router.handleMessage(rollA.msg);
    assert.equal(rollA.images.length, 1);
    const dropAId = rollA.images[0]!.id;
    assert.equal(rollA.images[0]!.caption.includes('Tiradas restantes: *2/3*'), true);

    const claimA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, quotedMessageId: dropAId, text: '.c' },
      sentIdCounter,
    );
    await router.handleMessage(claimA.msg);
    assert.equal(claimA.replies[0]?.includes('reclamó'), true);

    // 2) User B rolls `.r` and claims `.c`
    const rollB = createMockRouterMessage(
      { chatId: groupId, senderId: userBJid, text: '.r' },
      sentIdCounter,
    );
    await router.handleMessage(rollB.msg);
    assert.equal(rollB.images.length, 1);
    const dropBId = rollB.images[0]!.id;

    const claimB = createMockRouterMessage(
      { chatId: groupId, senderId: userBJid, quotedMessageId: dropBId, text: '.c' },
      sentIdCounter,
    );
    await router.handleMessage(claimB.msg);
    assert.equal(claimB.replies[0]?.includes('reclamó'), true);

    const userACardBefore = db.listUserCards(userAPhone)[0]!;
    const userBCardBefore = db.listUserCards(userBPhone)[0]!;

    // 3) `.inv` & `.coleccion` display cards and coins
    const invA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.coleccion' },
      sentIdCounter,
    );
    await router.handleMessage(invA.msg);
    assert.equal(invA.replies[0]?.includes(userACardBefore.name), true);
    assert.equal(invA.replies[0]?.includes('Monedas'), true);

    // 4) `.card 1` sends full card image + sheet
    const cardViewA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.card 1' },
      sentIdCounter,
    );
    await router.handleMessage(cardViewA.msg);
    assert.equal(cardViewA.images.length, 1);
    assert.equal(cardViewA.images[0]!.caption.includes(userACardBefore.name), true);

    // 5) `.trade @Sofia 1 1` (resolving `@lid` mention via group participant lookup) + `.aceptar`
    const tradeProp = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: userAJid,
        mentionedJids: [userBLid],
        resolveGroupParticipantPhone: async (_gid, jid) => (jid === userBLid ? userBPhone : null),
        text: '.trade @Sofia 1 1',
      },
      sentIdCounter,
    );
    await router.handleMessage(tradeProp.msg);
    assert.equal(tradeProp.replies[0]?.includes('Propuesta de intercambio'), true);

    // Wait > 60s -> trade expires!
    now += GACHA_TRADE_EXPIRY_MS + 1000;
    const expiredAccept = createMockRouterMessage(
      { chatId: groupId, senderId: userBJid, text: '.aceptar' },
      sentIdCounter,
    );
    await router.handleMessage(expiredAccept.msg);
    assert.equal(expiredAccept.replies[0]?.includes('expiró'), true);

    // Re-propose and accept within 60s -> cards swap atomically!
    const tradeProp2 = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: userAJid,
        mentionedJids: [userBJid],
        text: '.trade @Sofia 1 1',
      },
      sentIdCounter,
    );
    await router.handleMessage(tradeProp2.msg);

    const acceptOk = createMockRouterMessage(
      { chatId: groupId, senderId: userBJid, text: '.aceptar' },
      sentIdCounter,
    );
    await router.handleMessage(acceptOk.msg);
    assert.equal(acceptOk.replies[0]?.includes('Intercambio completado'), true);
    assert.equal(db.listUserCards(userAPhone)[0]!.malId, userBCardBefore.malId);
    assert.equal(db.listUserCards(userBPhone)[0]!.malId, userACardBefore.malId);

    // 6) `.vender 1` deletes card from User A and credits coins atomically
    const sellA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.vender 1' },
      sentIdCounter,
    );
    await router.handleMessage(sellA.msg);
    assert.equal(sellA.replies[0]?.includes('Vendiste'), true);
    assert.equal(db.listUserCards(userAPhone).length, 0);
    assert.equal(db.getUserGachaState(userAPhone).coins, userBCardBefore.value);

    db.close();
  });

  it('automatically fails over to AniList GraphQL when Jikan is unreachable and caches cards', async () => {
    const db = new BotDatabase(':memory:');
    let jikanAttempts = 0;
    let aniListAttempts = 0;

    const failoverFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.startsWith('https://api.jikan.moe/')) {
        jikanAttempts += 1;
        throw new Error('ConnectTimeoutError: api.jikan.moe unreachable');
      }

      if (url === 'https://graphql.anilist.co' || url === 'https://graphql.anilist.co/') {
        aniListAttempts += 1;
        return new Response(
          JSON.stringify({
            data: {
              Page: {
                characters: [
                  {
                    id: 127691,
                    name: { full: 'Satoru Gojou' },
                    favourites: 40_000,
                    image: {
                      large: 'https://s4.anilist.co/file/anilistcdn/character/large/b127691-test.jpg',
                    },
                    media: { nodes: [{ title: { romaji: 'Jujutsu Kaisen' } }] },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.startsWith('https://s4.anilist.co/')) {
        return new Response(FAKE_JPEG, {
          status: 200,
          headers: { 'content-type': 'image/jpeg', 'content-length': String(FAKE_JPEG.length) },
        });
      }

      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: failoverFetch,
      dnsResolver: PUBLIC_DNS,
      jikanMinIntervalMs: 0,
    });

    // Roll 1: tries Jikan (fails, trips 3-min circuit breaker), immediately succeeds via AniList!
    const r1 = await gacha.rollCard('5491111111111');
    assert.equal(r1.status, 'rolled');
    assert.equal(r1.card.name, 'Satoru Gojou');
    assert.equal(r1.card.animeTitle, 'Jujutsu Kaisen');
    assert.equal(r1.card.rarity, GachaRarity.Mitico);
    assert.equal(jikanAttempts, 1);
    assert.equal(aniListAttempts, 1);

    // Roll 2: skips dead Jikan immediately thanks to circuit breaker!
    const r2 = await gacha.rollCard('5491111111111');
    assert.equal(r2.status, 'rolled');
    assert.equal(jikanAttempts, 1);
    assert.equal(aniListAttempts, 2);

    db.close();
  });

  it('supports P2P card selling (.vender <nº> @usuario <precio> + .comprar/.aceptar) with strict <3x price cap', async () => {
    assert.equal(getMaxPlayerSalePrice(50), 149);
    assert.equal(getMaxPlayerSalePrice(150), 449);
    assert.equal(getMaxPlayerSalePrice(400), 1199);
    assert.equal(getMaxPlayerSalePrice(1000), 2999);
    assert.equal(getMaxPlayerSalePrice(2500), 7499);

    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const sentIdCounter = { value: 0 };
    const groupId = '12036300088@g.us';
    const sellerPhone = '5491111111111';
    const sellerJid = `${sellerPhone}@s.whatsapp.net`;
    const buyerPhone = '5491122222222';
    const buyerJid = `${buyerPhone}@s.whatsapp.net`;

    db.authorizeChat(groupId, sellerJid);
    db.registerUniqueUser(sellerPhone, 'Kazu', now);
    db.registerUniqueUser(buyerPhone, 'Sofia', now);

    db.upsertGachaCardsBatch([
      {
        malId: 45627,
        name: 'Levi',
        animeTitle: 'Shingeki no Kyojin',
        imageUrl: 'https://cdn.myanimelist.net/images/characters/2/241413.jpg',
        favorites: 42_000,
        rarity: GachaRarity.Legendario,
        value: 1000,
        cachedAt: now,
      },
      {
        malId: 417,
        name: 'Lelouch Lamperouge',
        animeTitle: 'Code Geass',
        imageUrl: 'https://cdn.myanimelist.net/images/characters/8/406163.jpg',
        favorites: 175_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
    ]);

    // Give seller Levi (base 1,000) and give buyer 3,000 coins by selling a card
    let dropOpen = true;
    db.claimGachaCardAtomically({
      userPhone: sellerPhone,
      malId: 45627,
      chatId: groupId,
      claimCooldownMs: 0,
      maxRolls: 3,
      now,
      canClaimDrop: () => dropOpen,
      markDropClaimed: () => {
        dropOpen = false;
      },
    });
    let dropOpen2 = true;
    const buyerSeed = db.claimGachaCardAtomically({
      userPhone: buyerPhone,
      malId: 417,
      chatId: groupId,
      claimCooldownMs: 0,
      maxRolls: 3,
      now,
      canClaimDrop: () => dropOpen2,
      markDropClaimed: () => {
        dropOpen2 = false;
      },
    });
    assert.equal(buyerSeed.status, 'claimed');
    // Buyer sells Lelouch to system -> buyer now has 2,500 coins
    db.sellUserCardAtomically(buyerPhone, buyerSeed.cardId, 3);
    assert.equal(db.getUserGachaState(buyerPhone).coins, 2500);

    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: createFakeJikanFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      jikanMinIntervalMs: 0,
    });
    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gemini = new GeminiChatService({
      db,
      client: { async createInteraction() { return { id: 'x', output_text: 'ok' }; } },
      model: 'gemini-helium',
      logger: createLogger('fatal'),
      now: () => now,
    });
    const router = new MessageRouter({
      auth,
      gemini,
      stickers: {} as StickerService,
      videos: {} as VideoDownloaderService,
      gacha,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // 1) Trying to sell Levi (base 1,000) for 3,000 (3x!) MUST be rejected!
    const tooExpensive = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: sellerJid,
        mentionedJids: [buyerJid],
        text: '.vender 1 @Sofia 3000',
      },
      sentIdCounter,
    );
    await router.handleMessage(tooExpensive.msg);
    assert.equal(tooExpensive.replies[0]?.includes('triplicar'), true);
    assert.equal(tooExpensive.replies[0]?.includes('2,999'), true);

    // 2) Trying to sell for 2,600 when buyer only has 2,500 coins -> rejected!
    const notEnoughCoins = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: sellerJid,
        mentionedJids: [buyerJid],
        text: '.vender 1 @Sofia 2600',
      },
      sentIdCounter,
    );
    await router.handleMessage(notEnoughCoins.msg);
    assert.equal(notEnoughCoins.replies[0]?.includes('solo tiene'), true);

    // 3) Valid offer: 2,200 (< 3x and <= buyer coins) -> expires after 60s if unaccepted
    const offer1 = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: sellerJid,
        mentionedJids: [buyerJid],
        text: '.vender 1 @Sofia 2200',
      },
      sentIdCounter,
    );
    await router.handleMessage(offer1.msg);
    assert.equal(offer1.replies[0]?.includes('Oferta de venta'), true);

    now += GACHA_SALE_EXPIRY_MS + 1000;
    const expiredBuy = createMockRouterMessage(
      { chatId: groupId, senderId: buyerJid, text: '.comprar' },
      sentIdCounter,
    );
    await router.handleMessage(expiredBuy.msg);
    assert.equal(expiredBuy.replies[0]?.includes('expiró'), true);

    // 4) Re-propose (using alternate order `.vender @Sofia 1 2200`) and accept with `.comprar` -> atomic transfer!
    const offer2 = createMockRouterMessage(
      {
        chatId: groupId,
        senderId: sellerJid,
        mentionedJids: [buyerJid],
        text: '.vender @Sofia 1 2200',
      },
      sentIdCounter,
    );
    await router.handleMessage(offer2.msg);
    assert.equal(offer2.replies[0]?.includes('Oferta de venta'), true);

    const buyOk = createMockRouterMessage(
      { chatId: groupId, senderId: buyerJid, text: '.comprar' },
      sentIdCounter,
    );
    await router.handleMessage(buyOk.msg);
    assert.equal(buyOk.replies[0]?.includes('Venta completada'), true);
    assert.equal(db.listUserCards(sellerPhone).length, 0);
    assert.equal(db.listUserCards(buyerPhone).length, 1);
    assert.equal(db.listUserCards(buyerPhone)[0]!.malId, 45627);
    assert.equal(db.getUserGachaState(buyerPhone).coins, 300);
    assert.equal(db.getUserGachaState(sellerPhone).coins, 2200);

    db.close();
  });
});
