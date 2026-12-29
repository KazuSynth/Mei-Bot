import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDeepSeekMessages,
  createDeepSeekAdapter,
  createDisabledAiAdapter,
  createFallbackAiAdapter,
  validateDeepSeekBaseUrl,
} from '../src/services/deepseek-adapter.ts';
import type { GeminiWebAdapter } from '../src/services/gemini-web-adapter.ts';
import { sanitizeLlmOutput } from '../src/services/mei-persona.ts';
import {
  formatAdminMenu,
  formatAutomationsMenu,
  formatCooldownMenu,
  formatFarewellMenu,
  formatHelpMenu,
  formatRemindersMenu,
  formatRulesMenu,
  formatSeriesSearchMenu,
  formatStatusMenu,
  formatUsersListMenu,
  formatWelcomeMenu,
} from '../src/services/menu-formatter.ts';

describe('DeepSeek API Adapter & Anti-SSRF', () => {
  it('validates official HTTPS DeepSeek URL and rejects SSRF / non-HTTPS / embedded creds', () => {
    assert.equal(validateDeepSeekBaseUrl('https://api.deepseek.com/'), 'https://api.deepseek.com');
    assert.equal(
      validateDeepSeekBaseUrl('https://api.deepseek.com/v1/'),
      'https://api.deepseek.com/v1',
    );
    assert.throws(() => validateDeepSeekBaseUrl('http://api.deepseek.com'));
    assert.throws(() => validateDeepSeekBaseUrl('https://127.0.0.1:8080'));
    assert.throws(() => validateDeepSeekBaseUrl('https://169.254.169.254/latest'));
    assert.throws(() => validateDeepSeekBaseUrl('https://evil.example.com'));
    assert.throws(() => validateDeepSeekBaseUrl('https://api.deepseek.com:8443'));
    assert.throws(() => validateDeepSeekBaseUrl('https://user:pass@api.deepseek.com'));
  });

  it('builds alternating DeepSeek messages collapsing consecutive user turns', () => {
    const messages = buildDeepSeekMessages({
      chatId: 'group@g.us',
      systemInstruction: 'Eres Mei.',
      groupMemory: '[Permisos: admin]',
      history: [
        { role: 'user', senderName: 'Kazu', content: 'hola' },
        { role: 'user', senderName: 'Sofi', content: 'que tal' },
        { role: 'model', senderName: 'Mei', content: 'todo bien' },
      ],
      prompt: 'Kazu dice: tira cartas',
    });

    assert.equal(messages.length, 4);
    assert.equal(messages[0]?.role, 'system');
    assert.equal(messages[0]?.content.includes('[Permisos: admin]'), true);
    assert.equal(messages[1]?.role, 'user');
    assert.equal(messages[1]?.content.includes('Kazu dice: hola'), true);
    assert.equal(messages[1]?.content.includes('Sofi dice: que tal'), true);
    assert.equal(messages[2]?.role, 'assistant');
    assert.equal(messages[3]?.role, 'user');
    assert.equal(messages[3]?.content, 'Kazu dice: tira cartas');
  });

  it('calls DeepSeek API with Bearer token, retries transient 503, and omits sampling params for reasoner', async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let attempts = 0;

    const fakeFetch: typeof fetch = async (_url, init) => {
      attempts += 1;
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      assert.equal(init?.redirect, 'error');
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers.Authorization, 'Bearer sk-test-secret-key-99999');

      if (attempts === 1) {
        return new Response('temporary overload', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'va, ahi van tus cartas [[ACTION:USER_ROLL]]' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const adapter = createDeepSeekAdapter({
      apiKey: 'sk-test-secret-key-99999',
      model: 'deepseek-chat',
      fetchFn: fakeFetch,
    });

    assert.equal(adapter.getModelLabel?.(), 'DeepSeek API (deepseek-chat)');
    const res = await adapter.sendChat({
      chatId: 'c1',
      prompt: 'Kazu dice: tira',
      systemInstruction: 'sys',
      history: [],
    });
    assert.equal(attempts, 2);
    assert.equal(res.text, 'va, ahi van tus cartas [[ACTION:USER_ROLL]]');
    assert.equal(res.metadata, null);
    assert.equal(seenBodies[0]?.temperature, 0.55);

    // Reasoner omits temperature
    let reasonerBody: Record<string, unknown> = {};
    const reasonerAdapter = createDeepSeekAdapter({
      apiKey: 'sk-test-secret-key-99999',
      model: 'deepseek-reasoner',
      fetchFn: async (_u, init) => {
        reasonerBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  reasoning_content: 'internal secret chain of thought',
                  content: 'listo bro',
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const rRes = await reasonerAdapter.sendChat({
      chatId: 'c2',
      prompt: 'hola',
      systemInstruction: 'sys',
      history: [],
    });
    assert.equal(rRes.text, 'listo bro');
    assert.equal('temperature' in reasonerBody, false);
  });

  it('redacts API keys from error messages and supports fallback adapter', async () => {
    const secret = 'sk-super-secret-value-12345';
    const failingDeepSeek = createDeepSeekAdapter({
      apiKey: secret,
      fetchFn: async () =>
        new Response(`invalid auth for ${secret}`, { status: 401 }),
    });

    await assert.rejects(
      () =>
        failingDeepSeek.sendChat({
          chatId: 'c3',
          prompt: 'hola',
          systemInstruction: 'sys',
          history: [],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secret), false);
        assert.equal(err.message.includes('[REDACTED_KEY]'), true);
        return true;
      },
    );

    let fallbackUsed = false;
    const fakeGemini: GeminiWebAdapter = {
      getModelLabel: () => 'Gemini Web',
      async sendChat() {
        fallbackUsed = true;
        return { text: 'respuesta respaldo', metadata: null };
      },
      async checkHealth() {
        return { reachable: true, ready: true };
      },
    };

    const combo = createFallbackAiAdapter(failingDeepSeek, fakeGemini);
    const out = await combo.sendChat({
      chatId: 'c3',
      prompt: 'hola',
      systemInstruction: 'sys',
      history: [],
    });
    assert.equal(fallbackUsed, true);
    assert.equal(out.text, 'respuesta respaldo');
  });

  it('strips <think> reasoning tags in sanitizeLlmOutput', () => {
    const cleaned = sanitizeLlmOutput(
      '<think>voy a analizar que accion usar</think>\nva Kazu, te tiro las cartas [[ACTION:USER_ROLL]]',
    );
    assert.equal(cleaned, 'va Kazu, te tiro las cartas [[ACTION:USER_ROLL]]');
  });

  it('provides a silent disabled AI adapter when MEI_AI_PROVIDER=off', async () => {
    const disabled = createDisabledAiAdapter();
    assert.equal(disabled.getModelLabel?.(), 'Desactivado (MEI_AI_PROVIDER=off)');
    const health = await disabled.checkHealth();
    assert.deepEqual(health, { reachable: false, ready: false });
    await assert.rejects(() =>
      disabled.sendChat({
        chatId: 'c-off',
        prompt: 'hola',
        systemInstruction: 'sys',
        history: [],
      }),
    );
  });
});

describe('Unified Card-Style Menu Formatter', () => {
  it('renders all menus with unified double-box headers and mobile dividers', () => {
    const help = formatHelpMenu();
    assert.equal(help.includes('╔══ ✨ 𝗠𝗘𝗜-𝗕𝗢𝗧 · 𝗧𝗘𝗦𝗘𝗟𝗜𝗔 ══╗'), true);
    assert.equal(help.includes('.yt <link>'), true);
    assert.equal(help.includes('Teselia'), true);

    const status = formatStatusMenu({
      uptimeHours: 2,
      uptimeMins: 15,
      memoryMb: 120,
      authorizedCount: 3,
      blockedCount: 1,
      aiEnabled: true,
      activeModelName: 'DeepSeek API (deepseek-chat)',
      chatActive: true,
      ffmpegAvailable: true,
      ytDlpAvailable: true,
    });
    assert.equal(status.includes('╔══ ⚡ 𝗘𝗦𝗧𝗔𝗗𝗢 𝗗𝗘 𝗠𝗘𝗜 ══╗'), true);
    assert.equal(status.includes('DeepSeek API (deepseek-chat)'), true);

    const admin = formatAdminMenu({
      aiEnabled: true,
      noCdMode: false,
      activeModelName: 'DeepSeek API (deepseek-chat)',
      authorizedLines: ['  *1.* Grupo Test'],
      blockedLines: [],
      principalAdmins: ['584121234567'],
      secondaryAdmins: [],
      registeredUsersCount: 5,
    });
    assert.equal(admin.includes('Panel Admin'), true);
    assert.equal(admin.includes('╔══ 🛡️ 𝗣𝗔𝗡𝗘𝗟 𝗔𝗗𝗠𝗜𝗡 ══╗'), true);

    const users = formatUsersListMenu({
      totalUsers: 1,
      userLines: ['  *1.* *Kazu* (`+58...`)'],
      orphanBanLines: [],
    });
    assert.equal(users.includes('╔══ 👥 𝗨𝗦𝗨𝗔𝗥𝗜𝗢𝗦 ══╗'), true);

    const cd = formatCooldownMenu({
      username: 'Kazu',
      rollStatus: '🎲 Listo',
      claimStatus: '🃏 Listo',
      dailyStatus: '🎁 Disponible',
      coins: 2500,
    });
    assert.equal(cd.includes('╔══ ⏱️ 𝗘𝗡𝗙𝗥𝗜𝗔𝗠𝗜𝗘𝗡𝗧𝗢 ══╗'), true);
    assert.equal(cd.includes('2,500'), true);

    const rules = formatRulesMenu({ ruleLines: [] });
    assert.equal(rules.includes('╔══ 📜 𝗥𝗘𝗚𝗟𝗔𝗦 𝗔𝗨𝗧𝗢𝗠𝗔́𝗧𝗜𝗖𝗔𝗦 ══╗'), true);

    const reminders = formatRemindersMenu({
      username: 'Kazu',
      items: [{ id: 1, inDuration: '10m', message: 'Tirar cartas' }],
    });
    assert.equal(reminders.includes('╔══ ⏰ 𝗥𝗘𝗖𝗢𝗥𝗗𝗔𝗧𝗢𝗥𝗜𝗢𝗦 ══╗'), true);

    const autos = formatAutomationsMenu({ automationLines: [] });
    assert.equal(autos.includes('╔══ 🔁 𝗔𝗨𝗧𝗢𝗠𝗔𝗧𝗜𝗭𝗔𝗖𝗜𝗢𝗡𝗘𝗦 ══╗'), true);

    const series = formatSeriesSearchMenu({
      typeIcon: '🎮',
      typeBold: '𝗝𝗨𝗘𝗚𝗢 𝗚𝗔𝗖𝗛𝗔',
      titleLine: '*Honkai: Star Rail*',
      totalSummary: '1 personaje(s)',
      freeCount: 1,
      ownedCount: 0,
      characterLines: ['🔴 *Kafka*'],
    });
    assert.equal(series.includes('╔══ 🎮 𝗝𝗨𝗘𝗚𝗢 𝗚𝗔𝗖𝗛𝗔 ══╗'), true);

    assert.equal(formatWelcomeMenu('Kazu', 'Grupo').includes('𝗕𝗜𝗘𝗡𝗩𝗘𝗡𝗜𝗗𝗔'), true);
    assert.equal(formatFarewellMenu('Kazu', 'Grupo').includes('𝗛𝗔𝗦𝗧𝗔 𝗣𝗥𝗢𝗡𝗧𝗢'), true);
  });
});
