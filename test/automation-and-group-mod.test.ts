import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageRouter, type IncomingBotMessage } from '../src/bot/message-router.ts';
import { BotDatabase } from '../src/db/database.ts';
import { AuthService } from '../src/security/auth-service.ts';
import type { DnsResolver } from '../src/security/url-validator.ts';
import { AutomationService } from '../src/services/automation-service.ts';
import { GachaRarity, GachaService } from '../src/services/gacha-service.ts';
import { GeminiChatService } from '../src/services/gemini-service.ts';
import { parseMeiAiActions } from '../src/services/mei-actions.ts';
import type { StickerService } from '../src/services/sticker-service.ts';
import type { VideoDownloaderService } from '../src/services/video-downloader.ts';
import { createLogger } from '../src/utils/logger.ts';

const PUBLIC_DNS: DnsResolver = async () => [{ address: '104.18.20.10', family: 4 }];
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function createMockMsg(
  overrides: Partial<IncomingBotMessage> & { chatId: string; senderId: string; text: string },
) {
  const replies: string[] = [];
  const chatSends: Array<{ chatId: string; text: string }> = [];
  const kicked: string[] = [];
  const added: string[] = [];

  const msg: IncomingBotMessage = {
    isFromBotAccount: false,
    isGroup: overrides.chatId.endsWith('@g.us'),
    isReplyToBot: false,
    isMentionedBot: false,
    botMentionTokens: ['584220473725'],
    mentionedJids: [],
    directMediaKind: 'none',
    quotedMediaKind: 'none',
    downloadDirectMedia: async () => null,
    downloadQuotedMedia: async () => null,
    getProfilePicture: async () => null,
    getGroupName: async () => 'Grupo Test',
    leaveGroup: async () => {},
    isBotGroupAdmin: async () => true,
    kickGroupParticipant: async (_gid, target) => {
      kicked.push(target);
      return { ok: true };
    },
    addGroupParticipant: async (_gid, phone) => {
      added.push(phone);
      return { ok: true, status: '200' };
    },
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

  return { msg, replies, chatSends, kicked, added };
}

describe('Admin Automation Rules, Group .kick/.add, and User Reminders', () => {
  it('parses new AI action tags for kick, add, rules, and reminders safely', () => {
    const adminParsed = parseMeiAiActions(
      'anotado [[ACTION:ADMIN_RULE_CMD:yt|3|1d|ban|1h|Juan]] [[ACTION:ADMIN_RULE_INSULT:kick|0|todos]]',
    );
    assert.equal(adminParsed.text, 'anotado');
    assert.deepEqual(adminParsed.actions, [
      {
        type: 'admin_rule_cmd',
        command: 'yt',
        count: 3,
        window: '1d',
        action: 'ban',
        duration: '1h',
        target: 'Juan',
      },
      {
        type: 'admin_rule_insult',
        action: 'kick',
        duration: '0',
        target: 'todos',
      },
    ]);

    const userParsed = parseMeiAiActions(
      'va, te aviso [[ACTION:REMIND_CD:all]] [[ACTION:REMIND_CUSTOM:20m|tirar cartas]]',
    );
    assert.equal(userParsed.text, 'va, te aviso');
    assert.deepEqual(userParsed.actions, [
      { type: 'remind_cd', scope: 'all' },
      { type: 'remind_custom', duration: '20m', message: 'tirar cartas' },
    ]);
  });

  it('supports admin .kick and .add when Mei is group admin, blocks non-admins & protects principal', async () => {
    const db = new BotDatabase(':memory:');
    const now = 1_700_000_000_000;
    const groupId = '12036310001@g.us';
    const adminPhone = '584140000001';
    const userPhone = '584140000002';

    db.authorizeChat(groupId, `${adminPhone}@s.whatsapp.net`);
    db.registerUniqueUser(adminPhone, 'Admin', now);
    db.registerUniqueUser(userPhone, 'Juan', now);

    const auth = new AuthService({ db, initialAdminNumbers: [adminPhone], onOtpGenerated: () => {} });
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: 'ok', metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
      logger: createLogger('fatal'),
      now: () => now,
    });
    const automation = new AutomationService({ db, logger: createLogger('fatal'), now: () => now });
    const router = new MessageRouter({
      auth,
      gemini,
      stickers: {} as StickerService,
      videos: {} as VideoDownloaderService,
      automation,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // Non-admin cannot kick or add
    const nonAdminKick = createMockMsg({ chatId: groupId, senderId: `${userPhone}@s.whatsapp.net`, text: '.kick Admin' });
    await router.handleMessage(nonAdminKick.msg);
    assert.equal(nonAdminKick.kicked.length, 0);
    assert.equal(nonAdminKick.replies[0]?.includes('admin'), true);

    // Admin kick fails gracefully if bot is NOT group admin
    const notGroupAdmin = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      text: '.kick Juan',
      isBotGroupAdmin: async () => false,
    });
    await router.handleMessage(notGroupAdmin.msg);
    assert.equal(notGroupAdmin.kicked.length, 0);
    assert.equal(notGroupAdmin.replies[0]?.includes('administradora del grupo'), true);

    // Admin kick succeeds when bot IS group admin
    const adminKick = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      text: '.kick Juan',
    });
    await router.handleMessage(adminKick.msg);
    assert.deepEqual(adminKick.kicked, [userPhone]);
    assert.equal(adminKick.replies[0]?.includes('saqué a *Juan*'), true);

    // Admin add succeeds by phone or registered username
    const adminAdd = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      text: '.add Juan',
    });
    await router.handleMessage(adminAdd.msg);
    assert.deepEqual(adminAdd.added, [userPhone]);
    assert.equal(adminAdd.replies[0]?.includes(`añadí a *+${userPhone}*`), true);

    // Cannot kick principal admin
    const kickPrincipal = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      text: '.kick Admin',
    });
    await router.handleMessage(kickPrincipal.msg);
    assert.equal(kickPrincipal.kicked.length, 0);
    assert.equal(kickPrincipal.replies[0]?.includes('admin principal'), true);

    db.close();
  });

  it('enforces admin AI-created rules: `.yt` 3x/day auto-ban and insult-Mei auto-kick/ban', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const groupId = '12036310002@g.us';
    const adminPhone = '584140000010';
    const juanPhone = '584140000020';

    db.authorizeChat(groupId, `${adminPhone}@s.whatsapp.net`);
    db.registerUniqueUser(adminPhone, 'Boss', now);
    db.registerUniqueUser(juanPhone, 'Juan', now);

    const auth = new AuthService({ db, initialAdminNumbers: [adminPhone], onOtpGenerated: () => {} });
    let nextAiReply = 'ok';
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: nextAiReply, metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
      logger: createLogger('fatal'),
      now: () => now,
    });
    const automation = new AutomationService({ db, logger: createLogger('fatal'), now: () => now });
    const fakeVideos = {
      download: async () => ({ buffer: Buffer.from('mp4'), sizeBytes: 1024 }),
    } as unknown as VideoDownloaderService;

    const router = new MessageRouter({
      auth,
      gemini,
      stickers: {} as StickerService,
      videos: fakeVideos,
      automation,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // 1) Admin tells Mei in natural language: "si Juan usa .yt 3 veces en 1 dia dale ban de 1h"
    nextAiReply = 'anotado [[ACTION:ADMIN_RULE_CMD:yt|3|1d|ban|1h|Juan]]';
    const setCmdRule = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      isMentionedBot: true,
      text: '@584220473725 si Juan usa .yt 3 veces en 1 dia banealo 1 hora',
    });
    await router.handleMessage(setCmdRule.msg);
    assert.equal(automation.listAdminRules(groupId).length, 1);

    // Juan uses .yt 1st and 2nd time -> allowed
    for (let i = 0; i < 2; i += 1) {
      const yt = createMockMsg({
        chatId: groupId,
        senderId: `${juanPhone}@s.whatsapp.net`,
        text: '.yt https://youtu.be/dQw4w9WgXcQ',
      });
      await router.handleMessage(yt.msg);
      assert.equal(db.getActiveUserBan(juanPhone, now), null);
    }

    // Juan uses .yt 3rd time in the same day -> auto-banned for 1h immediately!
    const yt3 = createMockMsg({
      chatId: groupId,
      senderId: `${juanPhone}@s.whatsapp.net`,
      text: '.yt https://youtu.be/dQw4w9WgXcQ',
    });
    await router.handleMessage(yt3.msg);
    const activeBan = db.getActiveUserBan(juanPhone, now);
    assert.ok(activeBan);
    assert.equal(activeBan.bannedUntil, now + 60 * 60 * 1000);
    assert.equal(yt3.replies[0]?.includes('Regla #1 aplicada'), true);

    // Unban Juan and test insult_mei rule with kick!
    db.unbanUser(juanPhone);
    nextAiReply = 'va, quien me insulte se va fuera [[ACTION:ADMIN_RULE_INSULT:kick|0|todos]]';
    const setInsultRule = createMockMsg({
      chatId: groupId,
      senderId: `${adminPhone}@s.whatsapp.net`,
      isMentionedBot: true,
      text: '@584220473725 saca a quien te insulte',
    });
    await router.handleMessage(setInsultRule.msg);

    const insultMsg = createMockMsg({
      chatId: groupId,
      senderId: `${juanPhone}@s.whatsapp.net`,
      isMentionedBot: true,
      text: '@584220473725 eres una idiota',
    });
    await router.handleMessage(insultMsg.msg);
    assert.deepEqual(insultMsg.kicked, [juanPhone]);
    assert.equal(insultMsg.replies[0]?.includes('expulsado del grupo'), true);

    db.close();
  });

  it('schedules user cooldown & custom reminders via AI or `.recordar` and delivers them on time', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const groupId = '12036310003@g.us';
    const userPhone = '584140000030';
    const userJid = `${userPhone}@s.whatsapp.net`;

    db.authorizeChat(groupId, userJid);
    db.registerUniqueUser(userPhone, 'Sofia', now);
    db.upsertGachaCardsBatch([
      {
        malId: 1_000_000_500,
        name: 'Frieren',
        animeTitle: 'Sousou no Frieren',
        imageUrl: 'https://s4.anilist.co/file/anilistcdn/character/large/b500-test.jpg',
        favorites: 25_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
    ]);

    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: (async () => new Response(FAKE_JPEG, { status: 200 })) as typeof fetch,
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
    });
    // Consume 1 roll so Sofia has a 15m roll cooldown
    db.consumeGachaRollAtomically(groupId, userPhone, 3, 15 * 60 * 1000, now);

    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: 'va Sofia, te aviso apenas se reinicie [[ACTION:REMIND_CD:all]]', metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
      logger: createLogger('fatal'),
      now: () => now,
    });

    const delivered: Array<{ chatId: string; text: string; mentions?: string[] }> = [];
    const automation = new AutomationService({ db, logger: createLogger('fatal'), now: () => now });
    automation.attachTransport({
      sendReminderText: async (chatId, text, mentions) => {
        delivered.push({ chatId, text, mentions });
      },
    });

    const router = new MessageRouter({
      auth,
      gemini,
      stickers: {} as StickerService,
      videos: {} as VideoDownloaderService,
      gacha,
      automation,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // User asks Mei via AI to remind them when CD resets
    const askMei = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 avisame cuando se reinicie mi cd',
    });
    await router.handleMessage(askMei.msg);
    assert.equal(automation.listUserReminders(userPhone).length, 1);

    // User also creates a custom 5m reminder via `.recordar`
    const customRem = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      text: '.recordar 5m revisar cartas',
    });
    await router.handleMessage(customRem.msg);
    assert.equal(automation.listUserReminders(userPhone).length, 2);

    // Advance 5 minutes -> custom reminder fires, CD reminder still waiting
    now += 5 * 60 * 1000;
    const sent1 = await automation.tickReminders();
    assert.equal(sent1, 1);
    assert.equal(delivered[0]?.text.includes('revisar cartas'), true);
    assert.deepEqual(delivered[0]?.mentions, [userJid]);

    // Advance another 10 minutes (total 15m) -> CD reminder fires!
    now += 10 * 60 * 1000;
    const sent2 = await automation.tickReminders();
    assert.equal(sent2, 1);
    assert.equal(delivered[1]?.text.includes('cooldown'), true);
    assert.equal(automation.listUserReminders(userPhone).length, 0);

    db.close();
  });

  it('lets Mei act as the full bot brain (stickers, video downloads, user card commands) and runs persistent automation loops (e.g. 2m CD reminder after every .r)', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const groupId = '12036310004@g.us';
    const userPhone = '584140000040';
    const userJid = `${userPhone}@s.whatsapp.net`;

    db.authorizeChat(groupId, userJid);
    db.registerUniqueUser(userPhone, 'Kazu', now);
    db.upsertGachaCardsBatch([
      {
        malId: 1_000_000_777,
        name: 'Kafka',
        animeTitle: 'Honkai: Star Rail',
        imageUrl: 'https://s4.anilist.co/file/anilistcdn/character/large/b777-test.jpg',
        favorites: 22_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
      {
        malId: 1_000_000_778,
        name: 'Firefly',
        animeTitle: 'Honkai: Star Rail',
        imageUrl: 'https://s4.anilist.co/file/anilistcdn/character/large/b778-test.jpg',
        favorites: 21_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
      {
        malId: 1_000_000_779,
        name: 'Acheron',
        animeTitle: 'Honkai: Star Rail',
        imageUrl: 'https://s4.anilist.co/file/anilistcdn/character/large/b779-test.jpg',
        favorites: 20_000,
        rarity: GachaRarity.Mitico,
        value: 2500,
        cachedAt: now,
      },
    ]);

    const auth = new AuthService({ db, onOtpGenerated: () => {} });
    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: (async () => new Response(FAKE_JPEG, { status: 200 })) as typeof fetch,
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
    });

    let nextAiReply = 'ok';
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat() { return { text: nextAiReply, metadata: null }; },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
      logger: createLogger('fatal'),
      now: () => now,
    });

    const deliveredReminders: Array<{ chatId: string; text: string }> = [];
    const automation = new AutomationService({ db, logger: createLogger('fatal'), now: () => now });
    automation.attachTransport({
      sendReminderText: async (chatId, text) => {
        deliveredReminders.push({ chatId, text });
      },
    });

    let stickerCalls = 0;
    const fakeStickers = {
      createSticker: async () => {
        stickerCalls += 1;
        return { webp: Buffer.from('RIFFxxxxWEBP'), isAnimated: false };
      },
    } as unknown as StickerService;

    let videoCalls = 0;
    const fakeVideos = {
      download: async () => {
        videoCalls += 1;
        return { buffer: Buffer.from('mp4'), sizeBytes: 2048 };
      },
    } as unknown as VideoDownloaderService;

    const router = new MessageRouter({
      auth,
      gemini,
      stickers: fakeStickers,
      videos: fakeVideos,
      gacha,
      automation,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // 1) User tells Mei: "cada que yo haga un .r hazme un recordatorio de cd 2 minutos despues"
    nextAiReply = 'listo Kazu, anotado [[ACTION:AUTO_ON_CMD:r|2m|remind_cd|all|self]]';
    const createLoop = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 cada que yo haga un .r hazme un recordatorio de cd 2 minutos despues',
    });
    await router.handleMessage(createLoop.msg);
    assert.equal(automation.listUserAutomations({ ownerUserId: userPhone }).length, 1);

    // 2) User runs `.r` -> loop schedules ONE reminder 2 minutes later automatically!
    const rollMsg = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      text: '.r',
    });
    await router.handleMessage(rollMsg.msg);
    assert.equal(automation.listUserReminders(userPhone).length, 1);

    // Advance 2 minutes -> reminder fires!
    now += 2 * 60 * 1000;
    const fired = await automation.tickReminders();
    assert.equal(fired, 1);
    assert.equal(deliveredReminders[0]?.text.includes('aviso automático'), true);

    // 3) User asks Mei directly for a sticker via natural language (Mei = Bot!)
    nextAiReply = 'va, ahi te va el sticker [[ACTION:STICKER]]';
    const stickerAsk = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      directMediaKind: 'image',
      downloadDirectMedia: async () => FAKE_JPEG,
      text: '@584220473725 hazme un sticker con esta foto',
    });
    await router.handleMessage(stickerAsk.msg);
    assert.equal(stickerCalls, 1);

    // 4) User asks Mei directly to download a TikTok video via natural language
    nextAiReply = 'te lo bajo ya [[ACTION:DOWNLOAD_VIDEO:https://vt.tiktok.com/abc123]]';
    const videoAsk = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 bajame este tiktok https://vt.tiktok.com/abc123',
    });
    await router.handleMessage(videoAsk.msg);
    assert.equal(videoCalls, 1);

    db.close();
  });

  it('reproduces real Termux group scenarios: auto-roll loop for 1 week, persistent CD watcher across cycles, claim-by-name without quoting, recent-media sticker without quoting, and stale gweb session rotation', async () => {
    const db = new BotDatabase(':memory:');
    let now = 1_700_000_000_000;
    const groupId = '120363142427814957@g.us';
    const userPhone = '584126542693';
    const userJid = `${userPhone}@s.whatsapp.net`;

    db.authorizeChat(groupId, userJid);
    db.registerUniqueUser(userPhone, 'Kazuki', now);
    // Simulate stale legacy unversioned `gweb:` metadata from before upgrade
    db.upsertChatSession({
      chatId: groupId,
      active: true,
      lastInteractionId: 'gweb:["stale_cid","stale_rid","stale_rcid"]',
      updatedAt: now - 1000,
    });

    const cards = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
      malId: 1_000_900_000 + n,
      name: `Hero_${n}`,
      animeTitle: 'Test Series',
      imageUrl: `https://s4.anilist.co/file/anilistcdn/character/large/b900${n}-test.jpg`,
      favorites: 18_000,
      rarity: GachaRarity.Mitico,
      value: 2500,
      cachedAt: now,
    }));
    db.upsertGachaCardsBatch(cards);

    const auth = new AuthService({ db, initialAdminNumbers: [userPhone], onOtpGenerated: () => {} });
    const gacha = new GachaService({
      db,
      logger: createLogger('fatal'),
      fetchFn: (async () => new Response(FAKE_JPEG, { status: 200 })) as typeof fetch,
      dnsResolver: PUBLIC_DNS,
      now: () => now,
      apiMinIntervalMs: 0,
    });

    let receivedMetaOnFirstCall: string[] | null | undefined = ['unexpected'];
    let nextAiReply = 'va Kazuki, yo te hago tus tiradas'; // Intentionally omit [[ACTION:...]] to also verify fallback intent resolver!
    const gemini = new GeminiChatService({
      db,
      webClient: {
        async sendChat(req) {
          if (receivedMetaOnFirstCall?.[0] === 'unexpected') {
            receivedMetaOnFirstCall = req.metadata;
          }
          return { text: nextAiReply, metadata: ['fresh_cid', 'fresh_rid', 'fresh_rcid'] };
        },
        async checkHealth() { return { reachable: true, ready: true }; },
      },
      logger: createLogger('fatal'),
      now: () => now,
    });

    const sentTexts: string[] = [];
    let sentImages = 0;
    const automation = new AutomationService({ db, gacha, logger: createLogger('fatal'), now: () => now });
    automation.attachTransport({
      sendReminderText: async (_cid, text) => {
        sentTexts.push(text);
      },
      sendGroupImage: async () => {
        sentImages += 1;
        return `AUTO_DROP_${sentImages}`;
      },
    });

    let stickerCount = 0;
    const fakeStickers = {
      createSticker: async () => {
        stickerCount += 1;
        return { sticker: Buffer.from('RIFFxxxxWEBP'), animated: false };
      },
    } as unknown as StickerService;

    const router = new MessageRouter({
      auth,
      gemini,
      stickers: fakeStickers,
      videos: {} as VideoDownloaderService,
      gacha,
      automation,
      logger: createLogger('fatal'),
      startedAt: now,
      getBinariesStatus: () => ({
        ffmpeg: { available: true, version: 'ok' },
        ffprobe: { available: true, version: 'ok' },
        ytDlp: { available: true, version: 'ok' },
      }),
    });

    // 1) Stale `gweb:` metadata was discarded (rotated cleanly to null on prompt upgrade!)
    // AND auto-roll loop activates + immediately rolls 3 cards & notifies Kazuki!
    const autoRollAsk = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 puedes hacer mis tiradas por mi y notificarme cada que lo hagas de manera automatica por una semana?',
    });
    await router.handleMessage(autoRollAsk.msg);
    assert.equal(receivedMetaOnFirstCall, null);
    assert.equal(sentImages, 3);
    assert.equal(sentTexts.some((t) => t.includes('tiradas automáticas')), true);

    // 2) Claim one of the active drops BY NAME without quoting the card photo!
    const activeDrops = gacha.listActiveDropsInChat(groupId, userPhone);
    const targetHeroName = activeDrops[1]!.card.name;
    nextAiReply = `de una, te reclamo a ${targetHeroName} [[ACTION:USER_CLAIM:${targetHeroName}]]`;
    const claimByName = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: `@584220473725 reclamame a ${targetHeroName}`,
    });
    await router.handleMessage(claimByName.msg);
    assert.equal(gacha.getInventory(groupId, userPhone).totalCards, 1);
    assert.equal(gacha.getInventory(groupId, userPhone).items[0]?.card.name, targetHeroName);

    // 3) Advance 15m -> auto-roll loop automatically rolls 3 MORE cards & notifies again!
    now += 15 * 60 * 1000 + 1000;
    await automation.tickReminders();
    assert.equal(sentImages, 6);

    // 4) Persistent CD watcher ("Cres una auto recordatorio de mi cd cada que ande listo")
    automation.clearUserAutomations(userPhone, groupId);
    nextAiReply = 'dale, yo te aviso siempre que ande listo'; // Fallback intent resolver catches AUTO_CD_WATCHER!
    const cdWatchAsk = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 Cres una auto recordatorio de mi cd cada que ande listo',
    });
    await router.handleMessage(cdWatchAsk.msg);
    const beforeCount = sentTexts.length;
    now += 15 * 60 * 1000 + 1000;
    await automation.tickReminders();
    assert.equal(sentTexts.length, beforeCount + 1);
    assert.equal(sentTexts.at(-1)?.includes('listo otra vez'), true);

    // 5) User sends a photo first, then asks "@Mei hazlo sticker" WITHOUT quoting the photo!
    const sendPhotoOnly = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      directMediaKind: 'image',
      downloadDirectMedia: async () => FAKE_JPEG,
      text: '',
    });
    await router.handleMessage(sendPhotoOnly.msg);

    nextAiReply = 'ahi va tu sticker'; // Fallback intent resolver catches STICKER with recent media!
    const askStickerNext = createMockMsg({
      chatId: groupId,
      senderId: userJid,
      isMentionedBot: true,
      text: '@584220473725 hazlo sticker',
    });
    await router.handleMessage(askStickerNext.msg);
    assert.equal(stickerCount, 1);

    db.close();
  });
});
