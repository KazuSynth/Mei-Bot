import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageRouter, type IncomingBotMessage } from '../src/bot/message-router.ts';
import { BotDatabase, type GachaCardCacheRecord } from '../src/db/database.ts';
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
  validateCardImageUrl,
} from '../src/services/gacha-service.ts';
import { GeminiChatService } from '../src/services/gemini-service.ts';
import type { StickerService } from '../src/services/sticker-service.ts';
import type { VideoDownloaderService } from '../src/services/video-downloader.ts';
import { createLogger } from '../src/utils/logger.ts';

const PUBLIC_DNS: DnsResolver = async () => [{ address: '104.18.20.10', family: 4 }];
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function createFakeAniListFetch(): typeof fetch {
  const sampleCharacters = [
    {
      id: 417,
      name: { full: 'Lelouch Lamperouge' },
      favourites: 55_000,
      image: { large: 'https://s4.anilist.co/file/anilistcdn/character/large/b417-test.jpg' },
      media: { nodes: [{ title: { romaji: 'Code Geass: Hangyaku no Lelouch' } }] },
    },
    {
      id: 45627,
      name: { full: 'Levi' },
      favourites: 18_500,
      image: { large: 'https://s4.anilist.co/file/anilistcdn/character/large/b45627-test.jpg' },
      media: { nodes: [{ title: { romaji: 'Shingeki no Kyojin' } }] },
    },
    {
      id: 71,
      name: { full: 'Edward Elric' },
      favourites: 4_500,
      image: { large: 'https://s4.anilist.co/file/anilistcdn/character/large/b71-test.jpg' },
      media: { nodes: [{ title: { romaji: 'Fullmetal Alchemist: Brotherhood' } }] },
    },
    {
      id: 1001,
      name: { full: 'Kagome Higurashi' },
      favourites: 850,
      image: { large: 'https://s4.anilist.co/file/anilistcdn/character/large/b1001-test.jpg' },
      media: { nodes: [{ title: { romaji: 'InuYasha' } }] },
    },
    {
      id: 9999,
      name: { full: 'Mob Character' },
      favourites: 120,
      image: { large: 'https://s4.anilist.co/file/anilistcdn/character/large/b9999-test.jpg' },
      media: { nodes: [{ title: { romaji: 'Anime Test' } }] },
    },
  ];

  return (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url === 'https://graphql.anilist.co' || url === 'https://graphql.anilist.co/') {
      return new Response(JSON.stringify({ data: { Page: { characters: sampleCharacters } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.startsWith('https://s4.anilist.co/') || url.startsWith('https://cdn.myanimelist.net/')) {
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
  it('calculates community-calibrated rarity, emoji, coin value, and mega-community visibility boost from AniList', () => {
    assert.deepEqual(calculateRarityFromFavorites(0), {
      key: GachaRarity.Comun,
      label: 'Común',
      emoji: '⚪',
      value: 50,
    });
    assert.deepEqual(calculateRarityFromFavorites(599), {
      key: GachaRarity.Comun,
      label: 'Común',
      emoji: '⚪',
      value: 50,
    });
    assert.deepEqual(calculateRarityFromFavorites(600), {
      key: GachaRarity.Raro,
      label: 'Raro',
      emoji: '🔵',
      value: 150,
    });
    assert.deepEqual(calculateRarityFromFavorites(1_799), {
      key: GachaRarity.Raro,
      label: 'Raro',
      emoji: '🔵',
      value: 150,
    });
    assert.deepEqual(calculateRarityFromFavorites(1_800), {
      key: GachaRarity.Epico,
      label: 'Épico',
      emoji: '🟣',
      value: 400,
    });
    assert.deepEqual(calculateRarityFromFavorites(4_999), {
      key: GachaRarity.Epico,
      label: 'Épico',
      emoji: '🟣',
      value: 400,
    });
    assert.deepEqual(calculateRarityFromFavorites(5_000), {
      key: GachaRarity.Legendario,
      label: 'Legendario',
      emoji: '🟡',
      value: 1000,
    });
    assert.deepEqual(calculateRarityFromFavorites(13_999), {
      key: GachaRarity.Legendario,
      label: 'Legendario',
      emoji: '🟡',
      value: 1000,
    });
    assert.deepEqual(calculateRarityFromFavorites(14_000), {
      key: GachaRarity.Mitico,
      label: 'Mítico',
      emoji: '🔴',
      value: 2500,
    });

    // Gentle +10% visibility boost for blockbuster franchises (>= 500k community on AniList)
    assert.equal(calculateRarityFromFavorites(13_000, 600_000).key, GachaRarity.Mitico);
    assert.equal(calculateRarityFromFavorites(4_600, 550_000).key, GachaRarity.Legendario);
    // Does not over-inflate mid-tier characters into Mythic
    assert.equal(calculateRarityFromFavorites(8_000, 600_000).key, GachaRarity.Legendario);

    assert.equal(parseRarityFilter('común'), GachaRarity.Comun);
    assert.equal(parseRarityFilter('EPICO'), GachaRarity.Epico);
    assert.equal(parseRarityFilter('legendario'), GachaRarity.Legendario);
    assert.equal(parseRarityFilter('mitico'), GachaRarity.Mitico);
    assert.equal(parseRarityFilter('inventada'), null);
  });

  it('enforces strict anti-SSRF validation on AniList & legacy MAL card image URLs', async () => {
    const validAniList = await validateCardImageUrl(
      'https://s4.anilist.co/file/anilistcdn/character/large/b127691-test.jpg',
      PUBLIC_DNS,
    );
    assert.equal(
      validAniList,
      'https://s4.anilist.co/file/anilistcdn/character/large/b127691-test.jpg',
    );

    // Legacy MAL cached cards remain readable
    const validLegacyMal = await validateCardImageUrl(
      'https://cdn.myanimelist.net/images/characters/8/406163.jpg',
      PUBLIC_DNS,
    );
    assert.equal(validLegacyMal, 'https://cdn.myanimelist.net/images/characters/8/406163.jpg');

    // Non-HTTPS, spoofed domain, credentials, non-443 port, raw IP -> all rejected
    await assert.rejects(() =>
      validateCardImageUrl('http://s4.anilist.co/file/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateCardImageUrl('https://s4.anilist.co.evil.com/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateCardImageUrl('https://evil.example.com/images/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateCardImageUrl('https://user:pass@s4.anilist.co/file/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() =>
      validateCardImageUrl('https://s4.anilist.co:8443/file/a.jpg', PUBLIC_DNS),
    );
    await assert.rejects(() => validateCardImageUrl('https://127.0.0.1/a.jpg', PUBLIC_DNS));

    // Private/loopback DNS rebinding -> rejected
    await assert.rejects(() =>
      validateCardImageUrl('https://s4.anilist.co/file/a.jpg', async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
    );
    await assert.rejects(() =>
      validateCardImageUrl('https://s4.anilist.co/file/a.jpg', async () => [
        { address: '::ffff:10.0.0.1', family: 6 },
      ]),
    );
  });

  it('enforces 3 rolls / 15m limit, 1 claim / 15m cooldown, 2m roller protection, 30m expiry, no-repeat per group, and atomic concurrent claims', async () => {
    assert.equal(GACHA_ROLLER_PROTECTION_MS, 2 * 60 * 1000);
    assert.equal(GACHA_DROP_EXPIRY_MS, 30 * 60 * 1000);

    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    let pickCounter = 0;

    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: createFakeAniListFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
      randomIntFn: (min, max) => {
        pickCounter += 1;
        return min + (pickCounter % (max - min));
      },
    });

    const userA = '5491111111111';
    const userB = '5491122222222';
    const userC = '5491133333333';
    const groupId = '12036300099@g.us';

    // 1) User A performs 3 rolls in groupId -> all succeed, 4th roll is blocked until 15m reset
    const rolledCards: GachaCardCacheRecord[] = [];
    for (let i = 0; i < 3; i += 1) {
      const res = await gacha.rollCard(groupId, userA);
      assert.equal(res.status, 'rolled');
      assert.equal(res.rollsLeft, 2 - i);
      assert.equal(res.imageBuffer.length, FAKE_JPEG.length);
      rolledCards.push(res.card);
    }

    const fourth = await gacha.rollCard(groupId, userA);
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
    assert.equal(db.listUserCards(groupId, winner).length, 1);
    assert.equal(db.listUserCards(groupId, loser).length, 0);

    // 2b) No-repeat rule: another drop of the SAME character in the SAME group CANNOT be claimed!
    gacha.registerActiveDrop({
      messageId: 'DROP_DUP',
      chatId: groupId,
      card: rolledCards[0]!,
      rollerPhone: loser,
    });
    const dupClaim = gacha.claimDrop({
      messageId: 'DROP_DUP',
      chatId: groupId,
      claimerPhone: loser,
    });
    assert.equal(dupClaim.status, 'already_owned_in_group');

    // 3) Winner tries to claim a second drop immediately -> blocked by 1 claim / 15m cooldown
    const otherCard = rolledCards.find((c) => c.malId !== rolledCards[0]!.malId)!;
    gacha.registerActiveDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      card: otherCard,
      rollerPhone: winner,
    });
    const secondClaim = gacha.claimDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      claimerPhone: winner,
    });
    assert.equal(secondClaim.status, 'cooldown');
    assert.equal(secondClaim.retryAfterMs <= 15 * 60 * 1000, true);

    // 4) Drop expires after 2 minutes without claim
    now += GACHA_DROP_EXPIRY_MS + 1000;
    const expiredClaim = gacha.claimDrop({
      messageId: 'DROP_2',
      chatId: groupId,
      claimerPhone: loser,
    });
    assert.equal(expiredClaim.status, 'expired');

    // 5) After 15m pass, BOTH User A's 3 rolls recharge AND winner's 15m claim cooldown resets!
    now += Math.max(GACHA_ROLL_WINDOW_MS, GACHA_CLAIM_COOLDOWN_MS);
    const rechargedRoll = await gacha.rollCard(groupId, userA);
    assert.equal(rechargedRoll.status, 'rolled');
    assert.equal(rechargedRoll.rollsLeft, 2);
    // Must NEVER roll the already-owned character in this group!
    assert.notEqual(rechargedRoll.card.malId, rolledCards[0]!.malId);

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
    assert.equal(db.listUserCards(groupId, winner).length, 2);

    db.close();
  });

  it('enforces group-only cards, per-group isolation, .cd cooldown view, and end-to-end .r/.c/.inv/.card/.trade/.vender', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const sentIdCounter = { value: 0 };
    const groupId = '12036300055@g.us';
    const otherGroupId = '12036300056@g.us';
    const userAPhone = '5491111111111';
    const userAJid = `${userAPhone}@s.whatsapp.net`;
    const userBPhone = '5491122222222';
    const userBJid = `${userBPhone}@s.whatsapp.net`;
    const userBLid = '88776655@lid';
    const userCPhone = '5491133333333';
    const userCJid = `${userCPhone}@s.whatsapp.net`;

    db.authorizeChat(groupId, userAJid);
    db.authorizeChat(otherGroupId, userAJid);
    db.authorizeChat(userCJid, userCJid);
    db.registerUniqueUser(userAPhone, 'Kazu', now);
    db.registerUniqueUser(userBPhone, 'Sofia', now);
    db.registerUniqueUser(userCPhone, 'Diego', now);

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
      fetchFn: createFakeAniListFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
      randomIntFn: (min, max) => {
        const idx = pickIndex;
        pickIndex += 1;
        return min + (idx % (max - min));
      },
    });

    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: 'ok', metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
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

    // 0a) Card commands are BLOCKED in private DMs (groups only!)
    for (const dmCmd of ['.r', '.c', '.cd', '.inv', '.card 1', '.vender 1']) {
      const dmAttempt = createMockRouterMessage(
        { chatId: userCJid, senderId: userCJid, isGroup: false, text: dmCmd },
        sentIdCounter,
      );
      await router.handleMessage(dmAttempt.msg);
      assert.equal(dmAttempt.replies[0]?.includes('solo funciona dentro de grupos'), true, `DM blocked for ${dmCmd}`);
    }

    // 0b) Unregistered user cannot roll with `.r`
    const unregRoll = createMockRouterMessage(
      { chatId: groupId, senderId: '5491199990000@s.whatsapp.net', text: '.r' },
      sentIdCounter,
    );
    await router.handleMessage(unregRoll.msg);
    assert.equal(unregRoll.images.length, 0);
    assert.equal(unregRoll.replies[0]?.includes('.user'), true);

    // 1) User A rolls `.r` and claims `.c` in groupId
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

    // 1b) `.cd` shows User A has 2/3 rolls left and `.c` on 15m cooldown
    const cdA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.cd' },
      sentIdCounter,
    );
    await router.handleMessage(cdA.msg);
    assert.equal(cdA.replies[0]?.includes('2/3'), true);
    assert.equal(cdA.replies[0]?.includes('En enfriamiento'), true);

    // 1c) Per-group isolation: in `otherGroupId`, User A has 0 cards and 3/3 rolls ready!
    const invOtherGroup = createMockRouterMessage(
      { chatId: otherGroupId, senderId: userAJid, text: '.inv' },
      sentIdCounter,
    );
    await router.handleMessage(invOtherGroup.msg);
    assert.equal(invOtherGroup.replies[0]?.includes('Todavía no tienes cartas en este grupo'), true);

    const cdOtherGroup = createMockRouterMessage(
      { chatId: otherGroupId, senderId: userAJid, text: '.cd' },
      sentIdCounter,
    );
    await router.handleMessage(cdOtherGroup.msg);
    assert.equal(cdOtherGroup.replies[0]?.includes('3/3'), true);
    assert.equal(cdOtherGroup.replies[0]?.includes('Listo para reclamar'), true);

    // 2) User B rolls `.r` and claims `.c` in groupId (guaranteed DIFFERENT character because no repeats!)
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

    const userACardBefore = db.listUserCards(groupId, userAPhone)[0]!;
    const userBCardBefore = db.listUserCards(groupId, userBPhone)[0]!;
    assert.notEqual(userACardBefore.malId, userBCardBefore.malId);

    // 3) `.inv` & `.coleccion` display group-scoped cards and coins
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

    // 5) `.trade @Sofia 1 1` + `.aceptar`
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

    now += GACHA_TRADE_EXPIRY_MS + 1000;
    const expiredAccept = createMockRouterMessage(
      { chatId: groupId, senderId: userBJid, text: '.aceptar' },
      sentIdCounter,
    );
    await router.handleMessage(expiredAccept.msg);
    assert.equal(expiredAccept.replies[0]?.includes('expiró'), true);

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
    assert.equal(db.listUserCards(groupId, userAPhone)[0]!.malId, userBCardBefore.malId);
    assert.equal(db.listUserCards(groupId, userBPhone)[0]!.malId, userACardBefore.malId);

    // 6) `.vender 1` deletes card from User A in groupId and credits coins in groupId
    const sellA = createMockRouterMessage(
      { chatId: groupId, senderId: userAJid, text: '.vender 1' },
      sentIdCounter,
    );
    await router.handleMessage(sellA.msg);
    assert.equal(sellA.replies[0]?.includes('Vendiste'), true);
    assert.equal(db.listUserCards(groupId, userAPhone).length, 0);
    assert.equal(db.getUserGachaState(groupId, userAPhone).coins, userBCardBefore.value);
    assert.equal(db.getUserGachaState(otherGroupId, userAPhone).coins, 0);

    db.close();
  });

  it('queries AniList GraphQL directly, caches cards in SQLite, and falls back to SQLite cache on transient network outage', async () => {
    const db = new BotDatabase(':memory:');
    const groupId = '12036300091@g.us';
    let aniListAttempts = 0;
    let shouldFailRemote = false;

    const aniFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === 'https://graphql.anilist.co' || url === 'https://graphql.anilist.co/') {
        aniListAttempts += 1;
        if (shouldFailRemote) {
          throw new Error('Temporary network timeout');
        }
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
      fetchFn: aniFetch,
      dnsResolver: PUBLIC_DNS,
      apiMinIntervalMs: 0,
    });

    const r1 = await gacha.rollCard(groupId, '5491111111111');
    assert.equal(r1.status, 'rolled');
    assert.equal(r1.card.name, 'Satoru Gojou');
    assert.equal(r1.card.animeTitle, 'Jujutsu Kaisen');
    assert.equal(r1.card.favorites, 40_000);
    assert.equal(r1.card.rarity, GachaRarity.Mitico);
    assert.equal(aniListAttempts, 1);

    // If AniList temporarily fails on the next roll, SQLite unowned cache still serves smoothly
    shouldFailRemote = true;
    const r2 = await gacha.rollCard(groupId, '5491111111111');
    assert.equal(r2.status, 'rolled');
    assert.equal(r2.card.name, 'Satoru Gojou');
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
    db.sellUserCardAtomically(groupId, buyerPhone, buyerSeed.cardId, 3);
    assert.equal(db.getUserGachaState(groupId, buyerPhone).coins, 2500);

    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: createFakeAniListFetch(),
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
    });
    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: 'ok', metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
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
    assert.equal(db.listUserCards(groupId, sellerPhone).length, 0);
    assert.equal(db.listUserCards(groupId, buyerPhone).length, 1);
    assert.equal(db.listUserCards(groupId, buyerPhone)[0]!.malId, 45627);
    assert.equal(db.getUserGachaState(groupId, buyerPhone).coins, 300);
    assert.equal(db.getUserGachaState(groupId, sellerPhone).coins, 2200);

    db.close();
  });
});
