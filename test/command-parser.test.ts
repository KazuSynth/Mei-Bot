import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CommandName, parseCommand, parseFlexibleDurationMs } from '../src/bot/command-parser.ts';

describe('Command Parser', () => {
  it('parses all supported dot commands and aliases', () => {
    assert.deepEqual(parseCommand('.s'), { name: CommandName.Sticker, args: '', raw: '.s' });
    assert.deepEqual(parseCommand('.SA'), { name: CommandName.StickerAudio, args: '', raw: '.SA' });
    assert.deepEqual(parseCommand('.chat Hola Mei!'), {
      name: CommandName.Chat,
      args: 'Hola Mei!',
      raw: '.chat Hola Mei!',
    });
    assert.deepEqual(parseCommand('.newchat'), { name: CommandName.NewChat, args: '', raw: '.newchat' });
    assert.deepEqual(parseCommand('.endchat'), { name: CommandName.EndChat, args: '', raw: '.endchat' });
    assert.deepEqual(parseCommand('.tk https://vt.tiktok.com/abc'), {
      name: CommandName.TikTok,
      args: 'https://vt.tiktok.com/abc',
      raw: '.tk https://vt.tiktok.com/abc',
    });
    assert.deepEqual(parseCommand('.x https://x.com/a/status/1'), {
      name: CommandName.Twitter,
      args: 'https://x.com/a/status/1',
      raw: '.x https://x.com/a/status/1',
    });
    assert.deepEqual(parseCommand('.yt https://youtu.be/jNQXAC9IVRw'), {
      name: CommandName.YouTube,
      args: 'https://youtu.be/jNQXAC9IVRw',
      raw: '.yt https://youtu.be/jNQXAC9IVRw',
    });
    assert.deepEqual(parseCommand('.ig https://www.instagram.com/reel/ABC123/'), {
      name: CommandName.Instagram,
      args: 'https://www.instagram.com/reel/ABC123/',
      raw: '.ig https://www.instagram.com/reel/ABC123/',
    });
    assert.deepEqual(parseCommand('.comprar'), {
      name: CommandName.BuyCard,
      args: '',
      raw: '.comprar',
    });
    assert.deepEqual(parseCommand('.start 123456'), {
      name: CommandName.Start,
      args: '123456',
      raw: '.start 123456',
    });
    assert.deepEqual(parseCommand('.stop'), { name: CommandName.Stop, args: '', raw: '.stop' });
    assert.deepEqual(parseCommand('.menu'), { name: CommandName.Help, args: '', raw: '.menu' });
    assert.deepEqual(parseCommand('.admin quitar 1'), {
      name: CommandName.Admin,
      args: 'quitar 1',
      raw: '.admin quitar 1',
    });
    assert.deepEqual(parseCommand('.iaoff'), { name: CommandName.IaOff, args: '', raw: '.iaoff' });
    assert.deepEqual(parseCommand('.iaon'), { name: CommandName.IaOn, args: '', raw: '.iaon' });
    assert.deepEqual(parseCommand('.nocd on'), { name: CommandName.NoCd, args: 'on', raw: '.nocd on' });
    assert.deepEqual(parseCommand('.ban @Juan 15m'), { name: CommandName.Ban, args: '@Juan 15m', raw: '.ban @Juan 15m' });
    assert.deepEqual(parseCommand('.unban Juan'), { name: CommandName.Unban, args: 'Juan', raw: '.unban Juan' });
    assert.deepEqual(parseCommand('.kick @Juan'), { name: CommandName.Kick, args: '@Juan', raw: '.kick @Juan' });
    assert.deepEqual(parseCommand('.add 584141234567'), { name: CommandName.Add, args: '584141234567', raw: '.add 584141234567' });
    assert.deepEqual(parseCommand('.reglas'), { name: CommandName.Rules, args: '', raw: '.reglas' });
    assert.deepEqual(parseCommand('.regla limite .yt 3 1d ban 1h'), { name: CommandName.Rules, args: 'limite .yt 3 1d ban 1h', raw: '.regla limite .yt 3 1d ban 1h' });
    assert.deepEqual(parseCommand('.recordar cd'), { name: CommandName.Remind, args: 'cd', raw: '.recordar cd' });
    assert.deepEqual(parseCommand('.recordatorios'), { name: CommandName.Reminders, args: '', raw: '.recordatorios' });
    assert.deepEqual(parseCommand('.cpay'), { name: CommandName.ClaimPay, args: '', raw: '.cpay' });
    assert.deepEqual(parseCommand('.anime jjk'), { name: CommandName.SearchAnime, args: 'jjk', raw: '.anime jjk' });
    assert.deepEqual(parseCommand('.manga berserk'), { name: CommandName.SearchManga, args: 'berserk', raw: '.manga berserk' });
    assert.deepEqual(parseCommand('.juego honkai star rail'), { name: CommandName.SearchGame, args: 'honkai star rail', raw: '.juego honkai star rail' });
    assert.deepEqual(parseCommand('.gacha hsr'), { name: CommandName.SearchGame, args: 'hsr', raw: '.gacha hsr' });

    assert.equal(parseFlexibleDurationMs('15m'), 15 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('2h'), 2 * 60 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('1d'), 24 * 60 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('1h30m'), 90 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('45'), 45 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('10 minutos'), 10 * 60 * 1000);
    assert.equal(parseFlexibleDurationMs('invalido'), null);
    assert.deepEqual(parseCommand('.ls'), { name: CommandName.Ls, args: '', raw: '.ls' });
    assert.deepEqual(parseCommand('.user Kazu'), {
      name: CommandName.User,
      args: 'Kazu',
      raw: '.user Kazu',
    });
    assert.deepEqual(parseCommand('.r'), { name: CommandName.Roll, args: '', raw: '.r' });
    assert.deepEqual(parseCommand('.c'), { name: CommandName.Claim, args: '', raw: '.c' });
    assert.deepEqual(parseCommand('.cd'), { name: CommandName.Cooldown, args: '', raw: '.cd' });
    assert.deepEqual(parseCommand('.cooldown'), {
      name: CommandName.Cooldown,
      args: '',
      raw: '.cooldown',
    });
    assert.deepEqual(parseCommand('.inv legendario'), {
      name: CommandName.Inventory,
      args: 'legendario',
      raw: '.inv legendario',
    });
    assert.deepEqual(parseCommand('.coleccion'), {
      name: CommandName.Inventory,
      args: '',
      raw: '.coleccion',
    });
    assert.deepEqual(parseCommand('.card 3'), { name: CommandName.Card, args: '3', raw: '.card 3' });
    assert.deepEqual(parseCommand('.vender 2'), {
      name: CommandName.Sell,
      args: '2',
      raw: '.vender 2',
    });
    assert.deepEqual(parseCommand('.trade @Sofia 2 1'), {
      name: CommandName.Trade,
      args: '@Sofia 2 1',
      raw: '.trade @Sofia 2 1',
    });
    assert.deepEqual(parseCommand('.aceptar'), {
      name: CommandName.AcceptTrade,
      args: '',
      raw: '.aceptar',
    });
  });

  it('ignores normal text, ellipses, numbers, removed aliases, and unknown commands', () => {
    assert.equal(parseCommand('Hola mundo'), null);
    assert.equal(parseCommand('...'), null);
    assert.equal(parseCommand('..s'), null);
    assert.equal(parseCommand('.5'), null);
    assert.equal(parseCommand('.nombre Kazu'), null);
    assert.equal(parseCommand('.soy Kazu'), null);
    assert.equal(parseCommand('.reg Kazu'), null);
    assert.equal(parseCommand('.unknowncmd arg'), null);
    assert.equal(parseCommand(''), null);
  });
});
