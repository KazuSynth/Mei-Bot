import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BotDatabase } from '../src/db/database.ts';
import { AuthService } from '../src/security/auth-service.ts';
import { hashSecret } from '../src/security/vault.ts';

describe('AuthService (.start OTP, lockout, and group password defense)', () => {
  it('issues single-use OTP in terminal and authorizes chat on valid match', () => {
    const db = new BotDatabase(':memory:');
    let now = 1_000_000;
    let issuedOtp = '';

    const auth = new AuthService({
      db,
      onOtpGenerated: (_chatId, otp) => {
        issuedOtp = otp;
      },
      now: () => now,
    });

    const chatId = '123456@s.whatsapp.net';
    assert.equal(auth.isAuthorized(chatId), false);

    const step1 = auth.handleStart({ chatId, senderId: chatId, isGroup: false });
    assert.equal(step1.status, 'otp_issued');
    assert.match(issuedOtp, /^\d{6}$/);

    const step2 = auth.handleStart({
      chatId,
      senderId: chatId,
      isGroup: false,
      secretInput: issuedOtp,
    });
    assert.deepEqual(step2, { status: 'authorized', shouldDeleteSecretMessage: true });
    assert.equal(auth.isAuthorized(chatId), true);

    // Calling .start again reports already_authorized
    assert.deepEqual(auth.handleStart({ chatId, senderId: chatId, isGroup: false }), {
      status: 'already_authorized',
    });

    // Revoking via .stop removes authorization and old OTP cannot be replayed
    assert.equal(auth.revokeChat(chatId), true);
    assert.equal(auth.isAuthorized(chatId), false);
    const replay = auth.handleStart({
      chatId,
      senderId: chatId,
      isGroup: false,
      secretInput: issuedOtp,
    });
    assert.equal(replay.status, 'rejected');

    db.close();
  });

  it('rejects expired OTPs', () => {
    const db = new BotDatabase(':memory:');
    let now = 1_000_000;
    let issuedOtp = '';

    const auth = new AuthService({
      db,
      onOtpGenerated: (_chatId, otp) => {
        issuedOtp = otp;
      },
      now: () => now,
    });

    const chatId = '999@s.whatsapp.net';
    auth.handleStart({ chatId, senderId: chatId, isGroup: false });

    // Advance past 120s TTL
    now += 121_000;
    const outcome = auth.handleStart({
      chatId,
      senderId: chatId,
      isGroup: false,
      secretInput: issuedOtp,
    });
    assert.equal(outcome.status, 'rejected');
    assert.equal(auth.isAuthorized(chatId), false);
    db.close();
  });

  it('locks out chat for 15 minutes after 3 failed attempts', () => {
    const db = new BotDatabase(':memory:');
    let now = 5_000_000;

    const auth = new AuthService({
      db,
      onOtpGenerated: () => {},
      now: () => now,
    });

    const chatId = 'brute@s.whatsapp.net';
    auth.handleStart({ chatId, senderId: chatId, isGroup: false });

    const r1 = auth.handleStart({ chatId, senderId: chatId, isGroup: false, secretInput: '000001' });
    assert.equal(r1.status, 'rejected');
    if (r1.status === 'rejected') assert.equal(r1.remainingAttempts, 2);

    const r2 = auth.handleStart({ chatId, senderId: chatId, isGroup: false, secretInput: '000002' });
    assert.equal(r2.status, 'rejected');
    if (r2.status === 'rejected') assert.equal(r2.remainingAttempts, 1);

    const r3 = auth.handleStart({ chatId, senderId: chatId, isGroup: false, secretInput: '000003' });
    assert.equal(r3.status, 'locked');

    // Subsequent attempts while locked stay locked
    const r4 = auth.handleStart({ chatId, senderId: chatId, isGroup: false });
    assert.equal(r4.status, 'locked');

    // After 15 minutes, unlocked again
    now += 15 * 60 * 1000 + 1;
    const r5 = auth.handleStart({ chatId, senderId: chatId, isGroup: false });
    assert.equal(r5.status, 'otp_issued');

    db.close();
  });

  it('blocks static chat password inside group chats (allows only in DM)', () => {
    const db = new BotDatabase(':memory:');
    const auth = new AuthService({
      db,
      chatPasswordHash: hashSecret('dm-secret-key'),
      onOtpGenerated: () => {},
    });

    const groupId = '1203630000@g.us';
    const groupRes = auth.handleStart({
      chatId: groupId,
      senderId: 'user1@s.whatsapp.net',
      isGroup: true,
      secretInput: 'dm-secret-key',
    });
    assert.equal(groupRes.status, 'rejected');
    if (groupRes.status === 'rejected') {
      assert.equal(groupRes.reason, 'group_static_password_blocked');
    }
    assert.equal(auth.isAuthorized(groupId), false);

    const dmId = 'user1@s.whatsapp.net';
    const dmRes = auth.handleStart({
      chatId: dmId,
      senderId: dmId,
      isGroup: false,
      secretInput: 'dm-secret-key',
    });
    assert.equal(dmRes.status, 'authorized');
    assert.equal(auth.isAuthorized(dmId), true);

    db.close();
  });

  it('revokes & blocks contacts/groups from running .start again until unblocked by admin', () => {
    const db = new BotDatabase(':memory:');
    let otpCalls = 0;

    const auth = new AuthService({
      db,
      initialAdminNumbers: ['5491100001111'],
      onOtpGenerated: () => {
        otpCalls += 1;
      },
    });

    assert.equal(auth.isAdmin('5491100001111@s.whatsapp.net', false), true);
    assert.equal(auth.isAdmin('5491199999999@s.whatsapp.net', false), false);
    assert.equal(auth.isAdmin('5491199999999@s.whatsapp.net', true), true);

    const contact = '5491122223333@s.whatsapp.net';
    db.authorizeChat(contact, contact);
    assert.equal(auth.isAuthorized(contact), true);

    auth.revokeAndBlockChat(contact, '5491100001111@s.whatsapp.net');
    assert.equal(auth.isAuthorized(contact), false);
    assert.equal(auth.isBlocked(contact), true);

    // Blocked contact cannot trigger OTP or restart
    const blockedStart = auth.handleStart({ chatId: contact, senderId: contact, isGroup: false });
    assert.deepEqual(blockedStart, { status: 'blocked' });
    assert.equal(otpCalls, 0);

    // Unblocking restores ability to start
    assert.equal(auth.unblockChat(contact), true);
    const allowedStart = auth.handleStart({ chatId: contact, senderId: contact, isGroup: false });
    assert.equal(allowedStart.status, 'otp_issued');
    assert.equal(otpCalls, 1);

    db.close();
  });
});
