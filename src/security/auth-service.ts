import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import type { AuthorizedChat, BlockedChat, BotDatabase } from '../db/database.ts';
import { verifySecretHash, type ScryptHashRecord } from './vault.ts';

const OTP_TTL_MS = 120_000; // 2 minutes
const MAX_FAILED_ATTEMPTS = 3;
const LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

interface PendingOtp {
  chatId: string;
  codeHash: Buffer;
  expiresAt: number;
}

export interface StartAuthRequest {
  chatId: string;
  senderId: string;
  isGroup: boolean;
  secretInput?: string;
}

export type StartAuthOutcome =
  | { status: 'already_authorized' }
  | { status: 'blocked' }
  | { status: 'otp_issued'; expiresInSeconds: number }
  | { status: 'authorized'; shouldDeleteSecretMessage: boolean }
  | { status: 'rejected'; remainingAttempts: number; reason: 'invalid_secret' | 'group_static_password_blocked' }
  | { status: 'locked'; retryAfterSeconds: number };

export interface AuthServiceOptions {
  db: BotDatabase;
  chatPasswordHash?: ScryptHashRecord;
  initialAdminNumbers?: string[];
  onOtpGenerated: (chatId: string, otp: string, expiresInSeconds: number) => void;
  now?: () => number;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function normalizePhoneDigits(jidOrPhone: string): string {
  const userPart = (jidOrPhone.split(':')[0] ?? jidOrPhone).split('@')[0] ?? jidOrPhone;
  return userPart.replace(/[^\d]/g, '');
}

export class AuthService {
  private readonly db: BotDatabase;
  private readonly chatPasswordHash?: ScryptHashRecord;
  private readonly onOtpGenerated: (chatId: string, otp: string, expiresInSeconds: number) => void;
  private readonly now: () => number;
  private readonly pendingOtps = new Map<string, PendingOtp>();
  private readonly principalAdmins: Set<string>;

  constructor(options: AuthServiceOptions) {
    this.db = options.db;
    this.chatPasswordHash = options.chatPasswordHash;
    this.onOtpGenerated = options.onOtpGenerated;
    this.now = options.now ?? (() => Date.now());
    this.principalAdmins = new Set<string>();

    for (const num of options.initialAdminNumbers ?? []) {
      const digits = normalizePhoneDigits(num);
      if (digits.length >= 8 && digits.length <= 15) {
        this.principalAdmins.add(digits);
      }
    }
  }

  isAuthorized(chatId: string): boolean {
    if (this.db.isChatBlocked(chatId)) {
      return false;
    }
    return this.db.isChatAuthorized(chatId);
  }

  isBlocked(chatId: string): boolean {
    return this.db.isChatBlocked(chatId);
  }

  isPrincipalAdmin(senderId: string, isFromBotAccount: boolean, senderAltId?: string): boolean {
    if (isFromBotAccount) {
      return true;
    }
    const primaryDigits = normalizePhoneDigits(senderId);
    if (primaryDigits && this.principalAdmins.has(primaryDigits)) {
      return true;
    }
    if (senderAltId) {
      const altDigits = normalizePhoneDigits(senderAltId);
      if (altDigits && this.principalAdmins.has(altDigits)) {
        return true;
      }
    }
    return false;
  }

  isPrincipalTarget(jidOrPhone: string): boolean {
    const digits = normalizePhoneDigits(jidOrPhone);
    return Boolean(digits && this.principalAdmins.has(digits));
  }

  isAdmin(senderId: string, isFromBotAccount: boolean, senderAltId?: string): boolean {
    if (this.isPrincipalAdmin(senderId, isFromBotAccount, senderAltId)) {
      return true;
    }
    const primaryDigits = normalizePhoneDigits(senderId);
    if (primaryDigits && this.db.isAdminNumber(primaryDigits)) {
      return true;
    }
    if (senderAltId) {
      const altDigits = normalizePhoneDigits(senderAltId);
      if (altDigits && this.db.isAdminNumber(altDigits)) {
        return true;
      }
    }
    return false;
  }

  addAdminNumber(rawPhone: string): string | null {
    const digits = normalizePhoneDigits(rawPhone);
    if (digits.length < 8 || digits.length > 15) {
      return null;
    }
    if (this.principalAdmins.has(digits)) {
      return digits;
    }
    this.db.addAdminNumber(digits, this.now());
    return digits;
  }

  removeAdminNumber(rawPhone: string): { removed: boolean; isPrincipal: boolean; digits: string | null } {
    const digits = normalizePhoneDigits(rawPhone);
    if (digits.length < 8 || digits.length > 15) {
      return { removed: false, isPrincipal: false, digits: null };
    }
    if (this.principalAdmins.has(digits)) {
      return { removed: false, isPrincipal: true, digits };
    }
    const removed = this.db.removeAdminNumber(digits);
    return { removed, isPrincipal: false, digits };
  }

  listPrincipalAdminNumbers(): string[] {
    return [...this.principalAdmins];
  }

  listAdminNumbers(): string[] {
    return this.db.listAdminNumbers().filter((n) => !this.principalAdmins.has(n));
  }

  revokeChat(chatId: string): boolean {
    this.pendingOtps.delete(chatId);
    return this.db.revokeChat(chatId);
  }

  /**
   * Revokes active authorization (if any) AND permanently blocks `.start` for this contact or group
   * until explicitly unblocked by an admin.
   */
  revokeAndBlockChat(chatId: string, blockedBy: string): { wasAuthorized: boolean } {
    this.pendingOtps.delete(chatId);
    const wasAuthorized = this.db.revokeChat(chatId);
    this.db.blockChat(chatId, blockedBy, this.now());
    return { wasAuthorized };
  }

  unblockChat(chatId: string): boolean {
    return this.db.unblockChat(chatId);
  }

  listAuthorizedChats(): AuthorizedChat[] {
    return this.db.listAuthorizedChats();
  }

  listBlockedChats(): BlockedChat[] {
    return this.db.listBlockedChats();
  }

  handleStart(req: StartAuthRequest): StartAuthOutcome {
    const currentTime = this.now();

    // Blocked contacts/groups cannot start or trigger terminal OTPs
    if (this.db.isChatBlocked(req.chatId)) {
      return { status: 'blocked' };
    }

    if (this.db.isChatAuthorized(req.chatId)) {
      return { status: 'already_authorized' };
    }

    // Check active lockout
    const attempt = this.db.getAuthAttempt(req.chatId);
    if (attempt && attempt.lockedUntil > currentTime) {
      const retryAfterSeconds = Math.ceil((attempt.lockedUntil - currentTime) / 1000);
      return { status: 'locked', retryAfterSeconds };
    }

    const secret = req.secretInput?.trim();
    if (!secret) {
      const otp = String(randomInt(100_000, 1_000_000));
      const expiresAt = currentTime + OTP_TTL_MS;
      this.pendingOtps.set(req.chatId, {
        chatId: req.chatId,
        codeHash: sha256Buffer(otp),
        expiresAt,
      });
      this.onOtpGenerated(req.chatId, otp, Math.floor(OTP_TTL_MS / 1000));
      return { status: 'otp_issued', expiresInSeconds: Math.floor(OTP_TTL_MS / 1000) };
    }

    // 1) Try one-time terminal OTP first (works in both DMs and groups safely because it is single-use)
    const pending = this.pendingOtps.get(req.chatId);
    if (pending) {
      if (pending.expiresAt <= currentTime) {
        this.pendingOtps.delete(req.chatId);
      } else {
        const candidateHash = sha256Buffer(secret);
        if (
          candidateHash.length === pending.codeHash.length &&
          timingSafeEqual(candidateHash, pending.codeHash)
        ) {
          this.pendingOtps.delete(req.chatId);
          this.db.resetAuthAttempt(req.chatId);
          this.db.authorizeChat(req.chatId, req.senderId, currentTime);
          return { status: 'authorized', shouldDeleteSecretMessage: true };
        }
      }
    }

    // 2) Optional static chat password (STRICTLY blocked inside group chats to avoid leaking secrets in group history)
    if (this.chatPasswordHash) {
      if (req.isGroup) {
        return {
          status: 'rejected',
          remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - (attempt?.failedCount ?? 0)),
          reason: 'group_static_password_blocked',
        };
      }
      if (verifySecretHash(secret, this.chatPasswordHash)) {
        this.pendingOtps.delete(req.chatId);
        this.db.resetAuthAttempt(req.chatId);
        this.db.authorizeChat(req.chatId, req.senderId, currentTime);
        return { status: 'authorized', shouldDeleteSecretMessage: true };
      }
    }

    // Record failure and enforce lockout
    const previousFailed = attempt && attempt.lockedUntil <= currentTime ? attempt.failedCount : 0;
    const nextFailed = previousFailed + 1;
    if (nextFailed >= MAX_FAILED_ATTEMPTS) {
      this.pendingOtps.delete(req.chatId);
      this.db.saveAuthAttempt({
        chatId: req.chatId,
        failedCount: 0,
        lockedUntil: currentTime + LOCKOUT_MS,
        updatedAt: currentTime,
      });
      return { status: 'locked', retryAfterSeconds: Math.ceil(LOCKOUT_MS / 1000) };
    }

    this.db.saveAuthAttempt({
      chatId: req.chatId,
      failedCount: nextFailed,
      lockedUntil: 0,
      updatedAt: currentTime,
    });

    return {
      status: 'rejected',
      remainingAttempts: MAX_FAILED_ATTEMPTS - nextFailed,
      reason: 'invalid_secret',
    };
  }
}
