import { DatabaseSync } from 'node:sqlite';

export interface AuthorizedChat {
  chatId: string;
  authorizedAt: number;
  authorizedBy: string;
}

export interface BlockedChat {
  chatId: string;
  blockedAt: number;
  blockedBy: string;
}

export interface AuthAttemptState {
  chatId: string;
  failedCount: number;
  lockedUntil: number;
  updatedAt: number;
}

export interface ChatSession {
  chatId: string;
  active: boolean;
  lastInteractionId: string | null;
  updatedAt: number;
}

export interface StoredChatMessage {
  role: 'user' | 'model';
  content: string;
  senderName: string | null;
  createdAt: number;
}

export interface StoredUser {
  userId: string;
  username: string;
  isCustom: boolean;
  updatedAt: number;
}

export interface UserTempBan {
  userId: string;
  bannedUntil: number;
  bannedBy: string;
  createdAt: number;
}

export type RegisterUniqueUserResult =
  | { status: 'ok'; userId: string; username: string; isNew: boolean }
  | { status: 'taken'; ownerUserId: string };

function extractPhoneDigitsIfPhoneJid(jid: string | undefined): string | null {
  if (!jid) return null;
  const trimmed = jid.trim();
  if (!trimmed) return null;
  if (/^\d{7,15}$/.test(trimmed)) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('@s.whatsapp.net') || lower.endsWith('@c.us')) {
    const beforeAt = trimmed.split('@')[0] ?? '';
    const userPart = beforeAt.split(':')[0] ?? '';
    if (/^\d{7,15}$/.test(userPart)) {
      return userPart;
    }
  }
  return null;
}

/**
 * Resolves a sender's canonical persistent user ID using their WhatsApp phone number
 * whenever available (handling Baileys v7 `@lid` + `participantAlt`/`remoteJidAlt` pairs),
 * so one person always maps to a single ID across DMs and groups.
 */
export function normalizeCanonicalUserId(senderId: string, senderAltId?: string): string {
  const primaryPhone = extractPhoneDigitsIfPhoneJid(senderId);
  if (primaryPhone) {
    return primaryPhone;
  }
  const altPhone = extractPhoneDigitsIfPhoneJid(senderAltId);
  if (altPhone) {
    return altPhone;
  }

  const atIdx = senderId.indexOf('@');
  if (atIdx !== -1) {
    const userPart = (senderId.slice(0, atIdx).split(':')[0] ?? '').trim().toLowerCase();
    const domain = senderId.slice(atIdx).trim().toLowerCase();
    return `${userPart}${domain}`;
  }
  return senderId.trim().toLowerCase();
}

const MAX_STORED_MESSAGES_PER_CHAT = 60;
const MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days retention TTL

export class BotDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS authorized_chats (
        chat_id TEXT PRIMARY KEY,
        authorized_at INTEGER NOT NULL,
        authorized_by TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS blocked_chats (
        chat_id TEXT PRIMARY KEY,
        blocked_at INTEGER NOT NULL,
        blocked_by TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_admins (
        phone_number TEXT PRIMARY KEY,
        added_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_attempts (
        chat_id TEXT PRIMARY KEY,
        failed_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        chat_id TEXT PRIMARY KEY,
        active INTEGER NOT NULL DEFAULT 0,
        last_interaction_id TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        username_lower TEXT,
        is_custom INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_bans (
        user_id TEXT PRIMARY KEY,
        banned_until INTEGER NOT NULL,
        banned_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'model')),
        sender_name TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_created
        ON chat_messages (chat_id, created_at DESC);
    `);

    // Safe non-destructive migrations for existing databases
    const msgCols = this.db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{ name: string }>;
    if (!msgCols.some((c) => c.name === 'sender_name')) {
      this.db.exec('ALTER TABLE chat_messages ADD COLUMN sender_name TEXT;');
    }
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    if (!userCols.some((c) => c.name === 'is_custom')) {
      this.db.exec('ALTER TABLE users ADD COLUMN is_custom INTEGER NOT NULL DEFAULT 0;');
    }
    if (!userCols.some((c) => c.name === 'username_lower')) {
      this.db.exec('ALTER TABLE users ADD COLUMN username_lower TEXT;');
    }

    // Migrate any legacy phone JIDs (`549...@s.whatsapp.net`) to canonical phone-digit IDs
    const existingUsers = this.db
      .prepare('SELECT user_id, username, username_lower, is_custom, updated_at FROM users')
      .all() as Array<{
      user_id: string;
      username: string;
      username_lower: string | null;
      is_custom: number;
      updated_at: number;
    }>;

    for (const row of existingUsers) {
      const canonical = normalizeCanonicalUserId(row.user_id);
      if (canonical !== row.user_id) {
        const conflict = this.db.prepare('SELECT 1 FROM users WHERE user_id = ?').get(canonical);
        if (!conflict) {
          this.db.prepare('UPDATE users SET user_id = ? WHERE user_id = ?').run(canonical, row.user_id);
        }
      }
    }

    // Backfill lowercase uniqueness keys for existing registered users without colliding
    const registeredRows = this.db
      .prepare('SELECT user_id, username, username_lower FROM users WHERE is_custom = 1 ORDER BY updated_at ASC')
      .all() as Array<{ user_id: string; username: string; username_lower: string | null }>;
    const seenLower = new Set<string>();
    for (const row of registeredRows) {
      let desired = (row.username_lower ?? row.username).trim().toLowerCase();
      if (!desired) continue;
      if (seenLower.has(desired)) {
        const suffix = row.user_id.replace(/[^\d]/g, '').slice(-4) || 'dup';
        desired = `${desired}_${suffix}`;
      }
      seenLower.add(desired);
      if (row.username_lower !== desired) {
        this.db
          .prepare('UPDATE users SET username_lower = ? WHERE user_id = ?')
          .run(desired, row.user_id);
      }
    }

    // Enforce global 1-username-per-person uniqueness across all registered users
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_registered_username_lower
        ON users (username_lower)
        WHERE is_custom = 1 AND username_lower IS NOT NULL;
    `);
  }

  // --- Authorized chats ---

  isChatAuthorized(chatId: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM authorized_chats WHERE chat_id = ?');
    return stmt.get(chatId) !== undefined;
  }

  authorizeChat(chatId: string, authorizedBy: string, now = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO authorized_chats (chat_id, authorized_at, authorized_by)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        authorized_at = excluded.authorized_at,
        authorized_by = excluded.authorized_by
    `);
    stmt.run(chatId, now, authorizedBy);
  }

  revokeChat(chatId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM authorized_chats WHERE chat_id = ?');
    const result = stmt.run(chatId);
    return Number(result.changes) > 0;
  }

  listAuthorizedChats(): AuthorizedChat[] {
    const stmt = this.db.prepare(
      'SELECT chat_id, authorized_at, authorized_by FROM authorized_chats ORDER BY authorized_at DESC',
    );
    const rows = stmt.all() as Array<{
      chat_id: string;
      authorized_at: number;
      authorized_by: string;
    }>;
    return rows.map((row) => ({
      chatId: row.chat_id,
      authorizedAt: row.authorized_at,
      authorizedBy: row.authorized_by,
    }));
  }

  // --- Blocked chats (prevent `.start` even if previously authorized) ---

  isChatBlocked(chatId: string): boolean {
    const stmt = this.db.prepare('SELECT 1 FROM blocked_chats WHERE chat_id = ?');
    return stmt.get(chatId) !== undefined;
  }

  blockChat(chatId: string, blockedBy: string, now = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO blocked_chats (chat_id, blocked_at, blocked_by)
      VALUES (?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        blocked_at = excluded.blocked_at,
        blocked_by = excluded.blocked_by
    `);
    stmt.run(chatId, now, blockedBy);
  }

  unblockChat(chatId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM blocked_chats WHERE chat_id = ?');
    const result = stmt.run(chatId);
    return Number(result.changes) > 0;
  }

  listBlockedChats(): BlockedChat[] {
    const stmt = this.db.prepare(
      'SELECT chat_id, blocked_at, blocked_by FROM blocked_chats ORDER BY blocked_at DESC',
    );
    const rows = stmt.all() as Array<{
      chat_id: string;
      blocked_at: number;
      blocked_by: string;
    }>;
    return rows.map((row) => ({
      chatId: row.chat_id,
      blockedAt: row.blocked_at,
      blockedBy: row.blocked_by,
    }));
  }

  // --- Bot admin numbers ---

  addAdminNumber(phoneNumber: string, now = Date.now()): void {
    const clean = phoneNumber.replace(/[^\d]/g, '');
    if (!clean) return;
    const stmt = this.db.prepare(`
      INSERT INTO bot_admins (phone_number, added_at)
      VALUES (?, ?)
      ON CONFLICT(phone_number) DO NOTHING
    `);
    stmt.run(clean, now);
  }

  listAdminNumbers(): string[] {
    const stmt = this.db.prepare('SELECT phone_number FROM bot_admins ORDER BY added_at ASC');
    const rows = stmt.all() as Array<{ phone_number: string }>;
    return rows.map((r) => r.phone_number);
  }

  isAdminNumber(phoneNumber: string): boolean {
    const clean = phoneNumber.replace(/[^\d]/g, '');
    if (!clean) return false;
    const stmt = this.db.prepare('SELECT 1 FROM bot_admins WHERE phone_number = ?');
    return stmt.get(clean) !== undefined;
  }

  removeAdminNumber(phoneNumber: string): boolean {
    const clean = phoneNumber.replace(/[^\d]/g, '');
    if (!clean) return false;
    const stmt = this.db.prepare('DELETE FROM bot_admins WHERE phone_number = ?');
    const result = stmt.run(clean);
    return Number(result.changes) > 0;
  }

  // --- Global bot settings (persistent across restarts) ---

  getSetting(key: string): string | null {
    const stmt = this.db.prepare('SELECT value FROM bot_settings WHERE key = ?');
    const row = stmt.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string, now = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO bot_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    stmt.run(key, value, now);
  }

  isAiEnabled(): boolean {
    return this.getSetting('ai_enabled') !== '0';
  }

  setAiEnabled(enabled: boolean, now = Date.now()): void {
    this.setSetting('ai_enabled', enabled ? '1' : '0', now);
  }

  // --- Auth lockout / rate-limiting state ---

  getAuthAttempt(chatId: string): AuthAttemptState | null {
    const stmt = this.db.prepare(
      'SELECT chat_id, failed_count, locked_until, updated_at FROM auth_attempts WHERE chat_id = ?',
    );
    const row = stmt.get(chatId) as
      | { chat_id: string; failed_count: number; locked_until: number; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      chatId: row.chat_id,
      failedCount: row.failed_count,
      lockedUntil: row.locked_until,
      updatedAt: row.updated_at,
    };
  }

  saveAuthAttempt(state: AuthAttemptState): void {
    const stmt = this.db.prepare(`
      INSERT INTO auth_attempts (chat_id, failed_count, locked_until, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        failed_count = excluded.failed_count,
        locked_until = excluded.locked_until,
        updated_at = excluded.updated_at
    `);
    stmt.run(state.chatId, state.failedCount, state.lockedUntil, state.updatedAt);
  }

  resetAuthAttempt(chatId: string): void {
    const stmt = this.db.prepare('DELETE FROM auth_attempts WHERE chat_id = ?');
    stmt.run(chatId);
  }

  // --- Persistent user profiles (phone-bound unique usernames & AI permission) ---

  registerUniqueUser(userId: string, username: string, now = Date.now()): RegisterUniqueUserResult {
    const canonicalId = normalizeCanonicalUserId(userId);
    const usernameLower = username.trim().toLowerCase();

    const owner = this.db
      .prepare('SELECT user_id FROM users WHERE is_custom = 1 AND username_lower = ?')
      .get(usernameLower) as { user_id: string } | undefined;

    if (owner && owner.user_id !== canonicalId) {
      return { status: 'taken', ownerUserId: owner.user_id };
    }

    const existing = this.getUser(canonicalId);
    const isNew = !(existing?.isCustom ?? false);

    try {
      const stmt = this.db.prepare(`
        INSERT INTO users (user_id, username, username_lower, is_custom, updated_at)
        VALUES (?, ?, ?, 1, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          username = excluded.username,
          username_lower = excluded.username_lower,
          is_custom = 1,
          updated_at = excluded.updated_at
      `);
      stmt.run(canonicalId, username, usernameLower, now);
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE')) {
        const raced = this.db
          .prepare('SELECT user_id FROM users WHERE is_custom = 1 AND username_lower = ?')
          .get(usernameLower) as { user_id: string } | undefined;
        return { status: 'taken', ownerUserId: raced?.user_id ?? 'unknown' };
      }
      throw err;
    }

    return { status: 'ok', userId: canonicalId, username, isNew };
  }

  upsertUser(userId: string, username: string, now = Date.now(), isCustom = false): void {
    const canonicalId = normalizeCanonicalUserId(userId);
    if (isCustom) {
      this.registerUniqueUser(canonicalId, username, now);
      return;
    }

    // Preserve user-chosen registered usernames when passive WhatsApp pushName arrives
    const stmt = this.db.prepare(`
      INSERT INTO users (user_id, username, username_lower, is_custom, updated_at)
      VALUES (?, ?, NULL, 0, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        username = CASE WHEN users.is_custom = 1 THEN users.username ELSE excluded.username END,
        updated_at = excluded.updated_at
    `);
    stmt.run(canonicalId, username, now);
  }

  getUser(userId: string): StoredUser | null {
    const canonicalId = normalizeCanonicalUserId(userId);
    const stmt = this.db.prepare(
      'SELECT user_id, username, is_custom, updated_at FROM users WHERE user_id = ?',
    );
    const row = stmt.get(canonicalId) as
      | { user_id: string; username: string; is_custom: number; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      userId: row.user_id,
      username: row.username,
      isCustom: row.is_custom === 1,
      updatedAt: row.updated_at,
    };
  }

  getRegisteredUser(userId: string): StoredUser | null {
    const user = this.getUser(userId);
    return user?.isCustom ? user : null;
  }

  isUserRegistered(userId: string): boolean {
    return this.getRegisteredUser(userId) !== null;
  }

  findUserByUsername(username: string): StoredUser | null {
    const usernameLower = username.trim().toLowerCase();
    if (!usernameLower) return null;
    const stmt = this.db.prepare(
      'SELECT user_id, username, is_custom, updated_at FROM users WHERE is_custom = 1 AND username_lower = ?',
    );
    const row = stmt.get(usernameLower) as
      | { user_id: string; username: string; is_custom: number; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      userId: row.user_id,
      username: row.username,
      isCustom: true,
      updatedAt: row.updated_at,
    };
  }

  listRegisteredUsers(): StoredUser[] {
    const stmt = this.db.prepare(
      'SELECT user_id, username, is_custom, updated_at FROM users WHERE is_custom = 1 ORDER BY updated_at DESC',
    );
    const rows = stmt.all() as Array<{
      user_id: string;
      username: string;
      is_custom: number;
      updated_at: number;
    }>;
    return rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      isCustom: true,
      updatedAt: row.updated_at,
    }));
  }

  deleteUser(userId: string): boolean {
    const canonicalId = normalizeCanonicalUserId(userId);
    const stmt = this.db.prepare('DELETE FROM users WHERE user_id = ?');
    const result = stmt.run(canonicalId);
    return Number(result.changes) > 0;
  }

  // --- Temporary per-user bot bans (e.g. 30 minutes) ---

  banUserTemporarily(
    userId: string,
    durationMs: number,
    bannedBy: string,
    now = Date.now(),
  ): UserTempBan {
    const canonicalId = normalizeCanonicalUserId(userId);
    const bannedUntil = now + durationMs;
    const stmt = this.db.prepare(`
      INSERT INTO user_bans (user_id, banned_until, banned_by, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        banned_until = excluded.banned_until,
        banned_by = excluded.banned_by,
        created_at = excluded.created_at
    `);
    stmt.run(canonicalId, bannedUntil, bannedBy, now);
    return { userId: canonicalId, bannedUntil, bannedBy, createdAt: now };
  }

  getActiveUserBan(userId: string, now = Date.now()): UserTempBan | null {
    const canonicalId = normalizeCanonicalUserId(userId);
    const stmt = this.db.prepare(
      'SELECT user_id, banned_until, banned_by, created_at FROM user_bans WHERE user_id = ?',
    );
    const row = stmt.get(canonicalId) as
      | { user_id: string; banned_until: number; banned_by: string; created_at: number }
      | undefined;
    if (!row) return null;
    if (row.banned_until <= now) {
      this.db.prepare('DELETE FROM user_bans WHERE user_id = ?').run(canonicalId);
      return null;
    }
    return {
      userId: row.user_id,
      bannedUntil: row.banned_until,
      bannedBy: row.banned_by,
      createdAt: row.created_at,
    };
  }

  unbanUser(userId: string): boolean {
    const canonicalId = normalizeCanonicalUserId(userId);
    const stmt = this.db.prepare('DELETE FROM user_bans WHERE user_id = ?');
    const result = stmt.run(canonicalId);
    return Number(result.changes) > 0;
  }

  listActiveUserBans(now = Date.now()): UserTempBan[] {
    this.db.prepare('DELETE FROM user_bans WHERE banned_until <= ?').run(now);
    const stmt = this.db.prepare(
      'SELECT user_id, banned_until, banned_by, created_at FROM user_bans ORDER BY banned_until DESC',
    );
    const rows = stmt.all() as Array<{
      user_id: string;
      banned_until: number;
      banned_by: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      userId: row.user_id,
      bannedUntil: row.banned_until,
      bannedBy: row.banned_by,
      createdAt: row.created_at,
    }));
  }

  // --- Gemini chat sessions ---

  getChatSession(chatId: string): ChatSession | null {
    const stmt = this.db.prepare(
      'SELECT chat_id, active, last_interaction_id, updated_at FROM chat_sessions WHERE chat_id = ?',
    );
    const row = stmt.get(chatId) as
      | {
          chat_id: string;
          active: number;
          last_interaction_id: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      chatId: row.chat_id,
      active: row.active === 1,
      lastInteractionId: row.last_interaction_id,
      updatedAt: row.updated_at,
    };
  }

  upsertChatSession(session: ChatSession): void {
    const stmt = this.db.prepare(`
      INSERT INTO chat_sessions (chat_id, active, last_interaction_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        active = excluded.active,
        last_interaction_id = excluded.last_interaction_id,
        updated_at = excluded.updated_at
    `);
    stmt.run(session.chatId, session.active ? 1 : 0, session.lastInteractionId, session.updatedAt);
  }

  appendChatMessage(
    chatId: string,
    role: 'user' | 'model',
    content: string,
    now = Date.now(),
    senderName?: string | null,
  ): void {
    const insert = this.db.prepare(
      'INSERT INTO chat_messages (chat_id, role, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run(chatId, role, senderName ?? null, content, now);

    // Keep bounded rolling history per chat (privacy & token minimization)
    const prune = this.db.prepare(`
      DELETE FROM chat_messages
      WHERE chat_id = ?
        AND id NOT IN (
          SELECT id FROM chat_messages
          WHERE chat_id = ?
          ORDER BY id DESC
          LIMIT ?
        )
    `);
    prune.run(chatId, chatId, MAX_STORED_MESSAGES_PER_CHAT);
  }

  getRecentMessages(chatId: string, limit = 16): StoredChatMessage[] {
    const stmt = this.db.prepare(`
      SELECT role, sender_name, content, created_at
      FROM chat_messages
      WHERE chat_id = ?
      ORDER BY id DESC
      LIMIT ?
    `);
    const rows = stmt.all(chatId, limit) as Array<{
      role: 'user' | 'model';
      sender_name: string | null;
      content: string;
      created_at: number;
    }>;
    return rows.reverse().map((row) => ({
      role: row.role,
      senderName: row.sender_name,
      content: row.content,
      createdAt: row.created_at,
    }));
  }

  clearChatHistory(chatId: string): void {
    const delMsgs = this.db.prepare('DELETE FROM chat_messages WHERE chat_id = ?');
    delMsgs.run(chatId);

    const resetSession = this.db.prepare(`
      INSERT INTO chat_sessions (chat_id, active, last_interaction_id, updated_at)
      VALUES (?, 1, NULL, ?)
      ON CONFLICT(chat_id) DO UPDATE SET
        active = 1,
        last_interaction_id = NULL,
        updated_at = excluded.updated_at
    `);
    resetSession.run(chatId, Date.now());
  }

  pruneExpiredMessages(now = Date.now()): number {
    const cutoff = now - MESSAGE_RETENTION_MS;
    const stmt = this.db.prepare('DELETE FROM chat_messages WHERE created_at < ?');
    const result = stmt.run(cutoff);
    return Number(result.changes);
  }

  close(): void {
    this.db.close();
  }
}
