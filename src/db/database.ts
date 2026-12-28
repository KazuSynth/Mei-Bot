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

export interface GachaCardCacheRecord {
  malId: number;
  name: string;
  animeTitle: string | null;
  imageUrl: string;
  favorites: number;
  rarity: string;
  value: number;
  cachedAt: number;
}

export interface UserCardRecord {
  id: number;
  userPhone: string;
  malId: number;
  chatId: string;
  obtainedAt: number;
  name: string;
  animeTitle: string | null;
  imageUrl: string;
  favorites: number;
  rarity: string;
  value: number;
}

export interface UserGachaStateRecord {
  chatId: string;
  userPhone: string;
  rollsLeft: number;
  lastRollReset: number;
  lastClaimAt: number;
  coins: number;
  lastDailyKey?: string;
}

export type AdminRuleType = 'cmd_limit' | 'insult_mei' | 'keyword_trigger';
export type AdminRuleActionType = 'ban' | 'kick';

export interface AdminRuleRecord {
  id: number;
  chatId: string; // group JID or '*'
  ruleType: AdminRuleType;
  targetUserId: string; // canonical userId or '*'
  triggerValue: string; // command name (without '.'), '' for insult_mei, or keyword
  thresholdCount: number;
  windowMs: number;
  actionType: AdminRuleActionType;
  actionDurationMs: number;
  createdBy: string;
  createdAt: number;
  enabled: boolean;
}

export type UserReminderKind = 'cd_roll' | 'cd_claim' | 'cd_any' | 'custom';

export interface UserReminderRecord {
  id: number;
  chatId: string;
  userId: string;
  userJid: string;
  username: string;
  kind: UserReminderKind;
  message: string;
  fireAt: number;
  createdAt: number;
  fired: boolean;
}

export type AutomationTriggerType =
  | 'on_command'
  | 'on_keyword'
  | 'auto_roll'
  | 'cd_watcher'
  | 'periodic';
export type AutomationEffectType =
  | 'remind_cd'
  | 'remind_custom'
  | 'run_command'
  | 'reply_text'
  | 'roll_cards'
  | 'watch_cd';

export interface UserAutomationRecord {
  id: number;
  chatId: string;
  ownerUserId: string;
  targetUserId: string; // canonical userId or '*' (admin-only)
  userJid: string;
  username: string;
  triggerType: AutomationTriggerType;
  triggerValue: string;
  delayMs: number;
  effectType: AutomationEffectType;
  effectPayload: string;
  expiresAt: number; // 0 = indefinite
  lastRunAt: number;
  createdAt: number;
  enabled: boolean;
}

export interface GroupStyleTermRecord {
  phrase: string;
  count: number;
  lastSeenAt: number;
}

export interface UserMemoryFactRecord {
  userId: string;
  username: string;
  fact: string;
  updatedAt: number;
}

export type ConsumeRollResult =
  | { ok: true; rollsLeft: number; nextResetInMs: number }
  | { ok: false; rollsLeft: 0; nextResetInMs: number };

export type AtomicClaimResult =
  | { status: 'claimed'; cardId: number; obtainedAt: number }
  | { status: 'cooldown'; retryAfterMs: number }
  | { status: 'already_claimed' }
  | { status: 'already_owned_in_group' };

export type AtomicPaidClaimResult =
  | { status: 'claimed'; cardId: number; obtainedAt: number; remainingCoins: number }
  | { status: 'insufficient_coins'; currentCoins: number; cost: number }
  | { status: 'already_claimed' }
  | { status: 'already_owned_in_group' };

export type AtomicSellResult =
  | { status: 'sold'; card: UserCardRecord; newCoins: number }
  | { status: 'not_found' };

export type AtomicTradeResult =
  | { status: 'traded' }
  | { status: 'invalid_ownership' };

export type AtomicPlayerSaleResult =
  | { status: 'completed'; buyerNewCoins: number; sellerNewCoins: number }
  | { status: 'invalid_ownership' }
  | { status: 'insufficient_coins'; buyerCoins: number };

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
export const DEFAULT_GACHA_STARTING_COINS = 1000;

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

      CREATE TABLE IF NOT EXISTS gacha_cards_cache (
        mal_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        anime_title TEXT,
        image_url TEXT NOT NULL,
        favorites INTEGER NOT NULL,
        rarity TEXT NOT NULL,
        value INTEGER NOT NULL,
        cached_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_phone TEXT NOT NULL,
        mal_id INTEGER NOT NULL REFERENCES gacha_cards_cache(mal_id),
        chat_id TEXT NOT NULL,
        obtained_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_cards_owner
        ON user_cards (chat_id, user_phone, obtained_at ASC, id ASC);

      CREATE TABLE IF NOT EXISTS user_gacha_state (
        user_phone TEXT PRIMARY KEY,
        rolls_left INTEGER NOT NULL DEFAULT 3,
        last_roll_reset INTEGER NOT NULL DEFAULT 0,
        last_claim_at INTEGER NOT NULL DEFAULT 0,
        coins INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS group_gacha_state (
        chat_id TEXT NOT NULL,
        user_phone TEXT NOT NULL,
        rolls_left INTEGER NOT NULL DEFAULT 3,
        last_roll_reset INTEGER NOT NULL DEFAULT 0,
        last_claim_at INTEGER NOT NULL DEFAULT 0,
        coins INTEGER NOT NULL DEFAULT 1000,
        last_daily_key TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (chat_id, user_phone)
      );

      CREATE TABLE IF NOT EXISTS group_style_memory (
        chat_id TEXT NOT NULL,
        phrase TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, phrase)
      );

      CREATE INDEX IF NOT EXISTS idx_group_style_chat_count
        ON group_style_memory (chat_id, count DESC, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS user_memory_facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        fact TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(chat_id, user_id, fact)
      );

      CREATE INDEX IF NOT EXISTS idx_user_memory_facts_chat
        ON user_memory_facts (chat_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS admin_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        rule_type TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        trigger_value TEXT NOT NULL,
        threshold_count INTEGER NOT NULL DEFAULT 1,
        window_ms INTEGER NOT NULL DEFAULT 86400000,
        action_type TEXT NOT NULL,
        action_duration_ms INTEGER NOT NULL DEFAULT 1800000,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_admin_rules_chat_enabled
        ON admin_rules (chat_id, enabled, id ASC);

      CREATE TABLE IF NOT EXISTS command_usage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        command TEXT NOT NULL,
        used_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cmd_usage_lookup
        ON command_usage_log (chat_id, user_id, command, used_at DESC);

      CREATE TABLE IF NOT EXISTS user_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_jid TEXT NOT NULL,
        username TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        fired INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_user_reminders_due
        ON user_reminders (fired, fire_at ASC);

      CREATE INDEX IF NOT EXISTS idx_user_reminders_owner
        ON user_reminders (user_id, fired, fire_at ASC);

      CREATE TABLE IF NOT EXISTS user_automations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        user_jid TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '',
        trigger_type TEXT NOT NULL,
        trigger_value TEXT NOT NULL,
        delay_ms INTEGER NOT NULL DEFAULT 0,
        effect_type TEXT NOT NULL,
        effect_payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL DEFAULT 0,
        last_run_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS idx_user_automations_lookup
        ON user_automations (chat_id, enabled, trigger_type, id ASC);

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

    const autoCols = this.db.prepare('PRAGMA table_info(user_automations)').all() as Array<{ name: string }>;
    if (!autoCols.some((c) => c.name === 'user_jid')) {
      this.db.exec("ALTER TABLE user_automations ADD COLUMN user_jid TEXT NOT NULL DEFAULT '';");
    }
    if (!autoCols.some((c) => c.name === 'username')) {
      this.db.exec("ALTER TABLE user_automations ADD COLUMN username TEXT NOT NULL DEFAULT '';");
    }
    if (!autoCols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE user_automations ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0;');
    }
    if (!autoCols.some((c) => c.name === 'last_run_at')) {
      this.db.exec('ALTER TABLE user_automations ADD COLUMN last_run_at INTEGER NOT NULL DEFAULT 0;');
    }

    const gachaStateCols = this.db
      .prepare('PRAGMA table_info(group_gacha_state)')
      .all() as Array<{ name: string }>;
    if (!gachaStateCols.some((c) => c.name === 'last_daily_key')) {
      this.db.exec("ALTER TABLE group_gacha_state ADD COLUMN last_daily_key TEXT NOT NULL DEFAULT '';");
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

    // Deduplicate any pre-existing duplicate (chat_id, mal_id) cards before enforcing no-repeat rule
    this.db.exec(`
      DELETE FROM user_cards
      WHERE id NOT IN (
        SELECT MIN(id) FROM user_cards GROUP BY chat_id, mal_id
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_cards_unique_per_group
        ON user_cards (chat_id, mal_id);
    `);

    // Non-destructive one-time migration of legacy global coins into per-group state
    const migratedFlag = this.db
      .prepare("SELECT value FROM bot_settings WHERE key = 'gacha_group_state_migrated'")
      .get() as { value: string } | undefined;
    if (!migratedFlag) {
      const legacyStates = this.db
        .prepare('SELECT user_phone, rolls_left, last_roll_reset, last_claim_at, coins FROM user_gacha_state WHERE coins > 0')
        .all() as Array<{
        user_phone: string;
        rolls_left: number;
        last_roll_reset: number;
        last_claim_at: number;
        coins: number;
      }>;
      for (const ls of legacyStates) {
        const groups = this.db
          .prepare("SELECT DISTINCT chat_id FROM user_cards WHERE user_phone = ? AND chat_id LIKE '%@g.us'")
          .all(ls.user_phone) as Array<{ chat_id: string }>;
        for (const g of groups) {
          this.db
            .prepare(
              `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(chat_id, user_phone) DO NOTHING`,
            )
            .run(g.chat_id, ls.user_phone, Math.min(3, ls.rolls_left), ls.last_roll_reset, ls.last_claim_at, ls.coins);
        }
      }
      this.db
        .prepare(
          `INSERT INTO bot_settings (key, value, updated_at)
           VALUES ('gacha_group_state_migrated', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        )
        .run(Date.now());
    }

    // One-time non-destructive recalibration of cached cards to balanced community AniList rarities (v3)
    const rarityV3Flag = this.db
      .prepare("SELECT value FROM bot_settings WHERE key = 'gacha_community_rarity_v3'")
      .get() as { value: string } | undefined;
    if (!rarityV3Flag) {
      this.db.exec(`
        UPDATE gacha_cards_cache
        SET
          rarity = CASE
            WHEN favorites >= 14000 THEN 'mitico'
            WHEN favorites >= 5000 THEN 'legendario'
            WHEN favorites >= 1800 THEN 'epico'
            WHEN favorites >= 600 THEN 'raro'
            ELSE 'comun'
          END,
          value = CASE
            WHEN favorites >= 14000 THEN 2500
            WHEN favorites >= 5000 THEN 1000
            WHEN favorites >= 1800 THEN 400
            WHEN favorites >= 600 THEN 150
            ELSE 50
          END;
      `);
      this.db
        .prepare(
          `INSERT INTO bot_settings (key, value, updated_at)
           VALUES ('gacha_community_rarity_v3', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        )
        .run(Date.now());
    }

    // Ensure fresh users who had an existing 0-coin / 0-card row receive the 1,000 starting coins
    const startCoinsFlag = this.db
      .prepare("SELECT value FROM bot_settings WHERE key = 'gacha_starting_coins_1000_v1'")
      .get() as { value: string } | undefined;
    if (!startCoinsFlag) {
      this.db.exec(`
        UPDATE group_gacha_state
        SET coins = 1000
        WHERE coins = 0
          AND NOT EXISTS (
            SELECT 1 FROM user_cards uc
            WHERE uc.chat_id = group_gacha_state.chat_id
              AND uc.user_phone = group_gacha_state.user_phone
          );
      `);
      this.db
        .prepare(
          `INSERT INTO bot_settings (key, value, updated_at)
           VALUES ('gacha_starting_coins_1000_v1', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        )
        .run(Date.now());
    }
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

  isGachaNoCdEnabled(): boolean {
    return this.getSetting('gacha_no_cd') === '1';
  }

  setGachaNoCdEnabled(enabled: boolean, now = Date.now()): void {
    this.setSetting('gacha_no_cd', enabled ? '1' : '0', now);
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

  // --- Group style & per-member long-term learning memory ---

  recordGroupStyleTerms(chatId: string, terms: string[], now = Date.now()): void {
    if (terms.length === 0) return;
    const upsert = this.db.prepare(`
      INSERT INTO group_style_memory (chat_id, phrase, count, last_seen_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(chat_id, phrase) DO UPDATE SET
        count = group_style_memory.count + 1,
        last_seen_at = excluded.last_seen_at
    `);
    for (const term of terms) {
      const clean = term.trim().toLowerCase().slice(0, 32);
      if (clean.length >= 2) {
        upsert.run(chatId, clean, now);
      }
    }
    // Bounded memory consolidation: keep top 80 most frequent/recent terms per chat
    this.db
      .prepare(
        `DELETE FROM group_style_memory
         WHERE chat_id = ?
           AND phrase NOT IN (
             SELECT phrase FROM group_style_memory
             WHERE chat_id = ?
             ORDER BY count DESC, last_seen_at DESC
             LIMIT 80
           )`,
      )
      .run(chatId, chatId);
  }

  getTopGroupStyleTerms(chatId: string, minCount = 2, limit = 10): GroupStyleTermRecord[] {
    const rows = this.db
      .prepare(
        `SELECT phrase, count, last_seen_at
         FROM group_style_memory
         WHERE chat_id = ? AND count >= ?
         ORDER BY count DESC, last_seen_at DESC
         LIMIT ?`,
      )
      .all(chatId, minCount, limit) as Array<{
      phrase: string;
      count: number;
      last_seen_at: number;
    }>;
    return rows.map((r) => ({
      phrase: r.phrase,
      count: r.count,
      lastSeenAt: r.last_seen_at,
    }));
  }

  upsertUserMemoryFact(
    chatId: string,
    userId: string,
    username: string,
    fact: string,
    now = Date.now(),
  ): void {
    const canonical = normalizeCanonicalUserId(userId);
    const cleanFact = fact.trim().slice(0, 90);
    if (!cleanFact) return;

    this.db
      .prepare(
        `INSERT INTO user_memory_facts (chat_id, user_id, username, fact, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, user_id, fact) DO UPDATE SET
           username = excluded.username,
           updated_at = excluded.updated_at`,
      )
      .run(chatId, canonical, username.slice(0, 32), cleanFact, now);

    // Consolidate: keep newest 8 facts per user per chat
    this.db
      .prepare(
        `DELETE FROM user_memory_facts
         WHERE chat_id = ? AND user_id = ?
           AND id NOT IN (
             SELECT id FROM user_memory_facts
             WHERE chat_id = ? AND user_id = ?
             ORDER BY updated_at DESC, id DESC
             LIMIT 8
           )`,
      )
      .run(chatId, canonical, chatId, canonical);
  }

  getChatMemoryFacts(
    chatId: string,
    priorityUserId?: string,
    limit = 10,
  ): UserMemoryFactRecord[] {
    const results: UserMemoryFactRecord[] = [];
    const seenIds = new Set<number>();

    if (priorityUserId) {
      const canonical = normalizeCanonicalUserId(priorityUserId);
      const priorityRows = this.db
        .prepare(
          `SELECT id, user_id, username, fact, updated_at
           FROM user_memory_facts
           WHERE chat_id = ? AND user_id = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`,
        )
        .all(chatId, canonical, Math.min(5, limit)) as Array<{
        id: number;
        user_id: string;
        username: string;
        fact: string;
        updated_at: number;
      }>;
      for (const r of priorityRows) {
        seenIds.add(r.id);
        results.push({
          userId: r.user_id,
          username: r.username,
          fact: r.fact,
          updatedAt: r.updated_at,
        });
      }
    }

    if (results.length < limit) {
      const remaining = limit - results.length;
      const otherRows = this.db
        .prepare(
          `SELECT id, user_id, username, fact, updated_at
           FROM user_memory_facts
           WHERE chat_id = ?
           ORDER BY updated_at DESC, id DESC
           LIMIT ?`,
        )
        .all(chatId, limit + 5) as Array<{
        id: number;
        user_id: string;
        username: string;
        fact: string;
        updated_at: number;
      }>;
      for (const r of otherRows) {
        if (seenIds.has(r.id)) continue;
        results.push({
          userId: r.user_id,
          username: r.username,
          fact: r.fact,
          updatedAt: r.updated_at,
        });
        if (results.length >= limit || results.length - seenIds.size >= remaining) {
          break;
        }
      }
    }

    return results;
  }

  // --- Gacha collectible cards (strictly per-group, unique per group, atomic claims/sales/trades) ---

  upsertGachaCardCache(card: GachaCardCacheRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO gacha_cards_cache (
        mal_id, name, anime_title, image_url, favorites, rarity, value, cached_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mal_id) DO UPDATE SET
        name = excluded.name,
        anime_title = COALESCE(excluded.anime_title, gacha_cards_cache.anime_title),
        image_url = excluded.image_url,
        favorites = excluded.favorites,
        rarity = excluded.rarity,
        value = excluded.value,
        cached_at = excluded.cached_at
    `);
    stmt.run(
      card.malId,
      card.name,
      card.animeTitle,
      card.imageUrl,
      card.favorites,
      card.rarity,
      card.value,
      card.cachedAt,
    );
  }

  upsertGachaCardsBatch(cards: GachaCardCacheRecord[]): void {
    if (cards.length === 0) return;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const card of cards) {
        this.upsertGachaCardCache(card);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getGachaCardByMalId(malId: number): GachaCardCacheRecord | null {
    const row = this.db
      .prepare(
        `SELECT mal_id, name, anime_title, image_url, favorites, rarity, value, cached_at
         FROM gacha_cards_cache WHERE mal_id = ?`,
      )
      .get(malId) as
      | {
          mal_id: number;
          name: string;
          anime_title: string | null;
          image_url: string;
          favorites: number;
          rarity: string;
          value: number;
          cached_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      malId: row.mal_id,
      name: row.name,
      animeTitle: row.anime_title,
      imageUrl: row.image_url,
      favorites: row.favorites,
      rarity: row.rarity,
      value: row.value,
      cachedAt: row.cached_at,
    };
  }

  listCachedGachaCardIdsInRange(minInclusive: number, maxExclusive: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT mal_id FROM gacha_cards_cache
         WHERE mal_id >= ? AND mal_id < ?
         ORDER BY mal_id ASC`,
      )
      .all(minInclusive, maxExclusive) as Array<{ mal_id: number }>;
    return rows.map((r) => r.mal_id);
  }

  countCachedGachaCards(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM gacha_cards_cache').get() as
      | { cnt: number }
      | undefined;
    return Number(row?.cnt ?? 0);
  }

  getOwnedMalIdsInChat(chatId: string): Set<number> {
    const rows = this.db
      .prepare('SELECT mal_id FROM user_cards WHERE chat_id = ?')
      .all(chatId) as Array<{ mal_id: number }>;
    return new Set(rows.map((r) => r.mal_id));
  }

  isCardOwnedInChat(chatId: string, malId: number): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM user_cards WHERE chat_id = ? AND mal_id = ?')
      .get(chatId, malId);
    return row !== undefined;
  }

  getCardOwnersMapInChat(chatId: string, malIds: number[]): Map<number, string> {
    const result = new Map<number, string>();
    if (malIds.length === 0) return result;
    const placeholders = malIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT mal_id, user_phone
         FROM user_cards
         WHERE chat_id = ? AND mal_id IN (${placeholders})`,
      )
      .all(chatId, ...malIds) as Array<{ mal_id: number; user_phone: string }>;
    for (const r of rows) {
      result.set(r.mal_id, r.user_phone);
    }
    return result;
  }

  countUnownedCachedGachaCardsByRarity(chatId: string, rarity: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM gacha_cards_cache c
         WHERE c.rarity = ?
           AND NOT EXISTS (
             SELECT 1 FROM user_cards uc WHERE uc.chat_id = ? AND uc.mal_id = c.mal_id
           )`,
      )
      .get(rarity, chatId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  getRandomUnownedCachedGachaCard(
    chatId: string,
    preferredRarity?: string,
    strictPreferred = false,
  ): GachaCardCacheRecord | null {
    type RawRow = {
      mal_id: number;
      name: string;
      anime_title: string | null;
      image_url: string;
      favorites: number;
      rarity: string;
      value: number;
      cached_at: number;
    };

    let row: RawRow | undefined;
    if (preferredRarity) {
      row = this.db
        .prepare(
          `SELECT c.mal_id, c.name, c.anime_title, c.image_url, c.favorites, c.rarity, c.value, c.cached_at
           FROM gacha_cards_cache c
           WHERE c.rarity = ?
             AND NOT EXISTS (
               SELECT 1 FROM user_cards uc WHERE uc.chat_id = ? AND uc.mal_id = c.mal_id
             )
           ORDER BY RANDOM()
           LIMIT 1`,
        )
        .get(preferredRarity, chatId) as RawRow | undefined;
      if (strictPreferred && !row) {
        return null;
      }
    }

    if (!row) {
      row = this.db
        .prepare(
          `SELECT c.mal_id, c.name, c.anime_title, c.image_url, c.favorites, c.rarity, c.value, c.cached_at
           FROM gacha_cards_cache c
           WHERE NOT EXISTS (
             SELECT 1 FROM user_cards uc WHERE uc.chat_id = ? AND uc.mal_id = c.mal_id
           )
           ORDER BY RANDOM()
           LIMIT 1`,
        )
        .get(chatId) as RawRow | undefined;
    }

    if (!row) return null;
    return {
      malId: row.mal_id,
      name: row.name,
      animeTitle: row.anime_title,
      imageUrl: row.image_url,
      favorites: row.favorites,
      rarity: row.rarity,
      value: row.value,
      cachedAt: row.cached_at,
    };
  }

  getUserGachaState(chatId: string, userPhone: string, maxRolls = 3): UserGachaStateRecord {
    const canonical = normalizeCanonicalUserId(userPhone);
    const row = this.db
      .prepare(
        `SELECT chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins, last_daily_key
         FROM group_gacha_state WHERE chat_id = ? AND user_phone = ?`,
      )
      .get(chatId, canonical) as
      | {
          chat_id: string;
          user_phone: string;
          rolls_left: number;
          last_roll_reset: number;
          last_claim_at: number;
          coins: number;
          last_daily_key: string;
        }
      | undefined;
    if (!row) {
      return {
        chatId,
        userPhone: canonical,
        rollsLeft: maxRolls,
        lastRollReset: 0,
        lastClaimAt: 0,
        coins: DEFAULT_GACHA_STARTING_COINS,
        lastDailyKey: '',
      };
    }
    return {
      chatId: row.chat_id,
      userPhone: row.user_phone,
      rollsLeft: row.rolls_left,
      lastRollReset: row.last_roll_reset,
      lastClaimAt: row.last_claim_at,
      coins: row.coins,
      lastDailyKey: row.last_daily_key ?? '',
    };
  }

  claimDailyRewardAtomically(params: {
    chatId: string;
    userPhone: string;
    cycleKey: string;
    rewardCoins: number;
    maxRolls?: number;
  }):
    | { status: 'claimed'; rewardCoins: number; newCoins: number }
    | { status: 'already_claimed'; currentCoins: number } {
    const canonical = normalizeCanonicalUserId(params.userPhone);
    const maxRolls = params.maxRolls ?? 3;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const state = this.getUserGachaState(params.chatId, canonical, maxRolls);
      if (state.lastDailyKey === params.cycleKey) {
        this.db.exec('COMMIT;');
        return { status: 'already_claimed', currentCoins: state.coins };
      }

      const newCoins = state.coins + params.rewardCoins;
      this.db
        .prepare(
          `INSERT INTO group_gacha_state (
            chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins, last_daily_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(chat_id, user_phone) DO UPDATE SET
            coins = excluded.coins,
            last_daily_key = excluded.last_daily_key`,
        )
        .run(
          params.chatId,
          canonical,
          state.rollsLeft,
          state.lastRollReset,
          state.lastClaimAt,
          newCoins,
          params.cycleKey,
        );

      this.db.exec('COMMIT;');
      return { status: 'claimed', rewardCoins: params.rewardCoins, newCoins };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  consumeGachaRollAtomically(
    chatId: string,
    userPhone: string,
    maxRolls: number,
    windowMs: number,
    now = Date.now(),
  ): ConsumeRollResult {
    const canonical = normalizeCanonicalUserId(userPhone);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const state = this.getUserGachaState(chatId, canonical, maxRolls);
      let rollsLeft = Math.min(state.rollsLeft, maxRolls);
      let lastRollReset = state.lastRollReset;

      if (lastRollReset === 0 || now - lastRollReset >= windowMs) {
        rollsLeft = maxRolls;
        lastRollReset = now;
      }

      const nextResetInMs = Math.max(0, windowMs - (now - lastRollReset));
      if (rollsLeft <= 0) {
        this.db.exec('COMMIT;');
        return { ok: false, rollsLeft: 0, nextResetInMs };
      }

      rollsLeft -= 1;
      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET
             rolls_left = excluded.rolls_left,
             last_roll_reset = excluded.last_roll_reset`,
        )
        .run(chatId, canonical, rollsLeft, lastRollReset, state.lastClaimAt, state.coins);

      this.db.exec('COMMIT;');
      return { ok: true, rollsLeft, nextResetInMs };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  refundGachaRoll(chatId: string, userPhone: string, maxRolls: number): void {
    const canonical = normalizeCanonicalUserId(userPhone);
    this.db
      .prepare(
        `UPDATE group_gacha_state
         SET rolls_left = MIN(?, rolls_left + 1)
         WHERE chat_id = ? AND user_phone = ?`,
      )
      .run(maxRolls, chatId, canonical);
  }

  claimGachaCardAtomically(params: {
    userPhone: string;
    malId: number;
    chatId: string;
    claimCooldownMs: number;
    maxRolls: number;
    now: number;
    canClaimDrop: () => boolean;
    markDropClaimed: () => void;
  }): AtomicClaimResult {
    const canonical = normalizeCanonicalUserId(params.userPhone);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (!params.canClaimDrop()) {
        this.db.exec('COMMIT;');
        return { status: 'already_claimed' };
      }

      // Enforce no-repeat rule per group atomically
      if (this.isCardOwnedInChat(params.chatId, params.malId)) {
        this.db.exec('COMMIT;');
        return { status: 'already_owned_in_group' };
      }

      const state = this.getUserGachaState(params.chatId, canonical, params.maxRolls);
      if (state.lastClaimAt > 0 && params.now - state.lastClaimAt < params.claimCooldownMs) {
        const retryAfterMs = params.claimCooldownMs - (params.now - state.lastClaimAt);
        this.db.exec('COMMIT;');
        return { status: 'cooldown', retryAfterMs };
      }

      const insertResult = this.db
        .prepare(
          `INSERT INTO user_cards (user_phone, mal_id, chat_id, obtained_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(canonical, params.malId, params.chatId, params.now);

      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET
             last_claim_at = excluded.last_claim_at`,
        )
        .run(
          params.chatId,
          canonical,
          state.rollsLeft,
          state.lastRollReset,
          params.now,
          state.coins,
        );

      params.markDropClaimed();
      this.db.exec('COMMIT;');
      return {
        status: 'claimed',
        cardId: Number(insertResult.lastInsertRowid),
        obtainedAt: params.now,
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  /**
   * Executes `.cpay` atomically: deducts `costCoins` (500) and claims the card WITHOUT
   * checking or overwriting the normal free `.c` cooldown (`last_claim_at`).
   */
  claimGachaCardWithCoinsAtomically(params: {
    userPhone: string;
    malId: number;
    chatId: string;
    costCoins: number;
    maxRolls: number;
    now: number;
    canClaimDrop: () => boolean;
    markDropClaimed: () => void;
  }): AtomicPaidClaimResult {
    const canonical = normalizeCanonicalUserId(params.userPhone);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (!params.canClaimDrop()) {
        this.db.exec('COMMIT;');
        return { status: 'already_claimed' };
      }

      if (this.isCardOwnedInChat(params.chatId, params.malId)) {
        this.db.exec('COMMIT;');
        return { status: 'already_owned_in_group' };
      }

      const state = this.getUserGachaState(params.chatId, canonical, params.maxRolls);
      if (state.coins < params.costCoins) {
        this.db.exec('COMMIT;');
        return {
          status: 'insufficient_coins',
          currentCoins: state.coins,
          cost: params.costCoins,
        };
      }

      const remainingCoins = state.coins - params.costCoins;
      const insertResult = this.db
        .prepare(
          `INSERT INTO user_cards (user_phone, mal_id, chat_id, obtained_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(canonical, params.malId, params.chatId, params.now);

      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET
             coins = excluded.coins`,
        )
        .run(
          params.chatId,
          canonical,
          state.rollsLeft,
          state.lastRollReset,
          state.lastClaimAt,
          remainingCoins,
        );

      params.markDropClaimed();
      this.db.exec('COMMIT;');
      return {
        status: 'claimed',
        cardId: Number(insertResult.lastInsertRowid),
        obtainedAt: params.now,
        remainingCoins,
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  listUserCards(chatId: string, userPhone: string): UserCardRecord[] {
    const canonical = normalizeCanonicalUserId(userPhone);
    const rows = this.db
      .prepare(
        `SELECT uc.id, uc.user_phone, uc.mal_id, uc.chat_id, uc.obtained_at,
                c.name, c.anime_title, c.image_url, c.favorites, c.rarity, c.value
         FROM user_cards uc
         INNER JOIN gacha_cards_cache c ON c.mal_id = uc.mal_id
         WHERE uc.chat_id = ? AND uc.user_phone = ?
         ORDER BY uc.obtained_at ASC, uc.id ASC`,
      )
      .all(chatId, canonical) as Array<{
      id: number;
      user_phone: string;
      mal_id: number;
      chat_id: string;
      obtained_at: number;
      name: string;
      anime_title: string | null;
      image_url: string;
      favorites: number;
      rarity: string;
      value: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      userPhone: r.user_phone,
      malId: r.mal_id,
      chatId: r.chat_id,
      obtainedAt: r.obtained_at,
      name: r.name,
      animeTitle: r.anime_title,
      imageUrl: r.image_url,
      favorites: r.favorites,
      rarity: r.rarity,
      value: r.value,
    }));
  }

  sellUserCardAtomically(
    chatId: string,
    userPhone: string,
    cardId: number,
    maxRolls = 3,
  ): AtomicSellResult {
    const canonical = normalizeCanonicalUserId(userPhone);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare(
          `SELECT uc.id, uc.user_phone, uc.mal_id, uc.chat_id, uc.obtained_at,
                  c.name, c.anime_title, c.image_url, c.favorites, c.rarity, c.value
           FROM user_cards uc
           INNER JOIN gacha_cards_cache c ON c.mal_id = uc.mal_id
           WHERE uc.id = ? AND uc.chat_id = ? AND uc.user_phone = ?`,
        )
        .get(cardId, chatId, canonical) as
        | {
            id: number;
            user_phone: string;
            mal_id: number;
            chat_id: string;
            obtained_at: number;
            name: string;
            anime_title: string | null;
            image_url: string;
            favorites: number;
            rarity: string;
            value: number;
          }
        | undefined;

      if (!row) {
        this.db.exec('COMMIT;');
        return { status: 'not_found' };
      }

      this.db
        .prepare('DELETE FROM user_cards WHERE id = ? AND chat_id = ? AND user_phone = ?')
        .run(cardId, chatId, canonical);

      const state = this.getUserGachaState(chatId, canonical, maxRolls);
      const newCoins = state.coins + row.value;
      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET
             coins = excluded.coins`,
        )
        .run(chatId, canonical, state.rollsLeft, state.lastRollReset, state.lastClaimAt, newCoins);

      this.db.exec('COMMIT;');
      return {
        status: 'sold',
        newCoins,
        card: {
          id: row.id,
          userPhone: row.user_phone,
          malId: row.mal_id,
          chatId: row.chat_id,
          obtainedAt: row.obtained_at,
          name: row.name,
          animeTitle: row.anime_title,
          imageUrl: row.image_url,
          favorites: row.favorites,
          rarity: row.rarity,
          value: row.value,
        },
      };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  swapUserCardsAtomically(
    chatId: string,
    userPhoneA: string,
    cardIdA: number,
    userPhoneB: string,
    cardIdB: number,
  ): AtomicTradeResult {
    const canonicalA = normalizeCanonicalUserId(userPhoneA);
    const canonicalB = normalizeCanonicalUserId(userPhoneB);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const ownA = this.db
        .prepare('SELECT 1 FROM user_cards WHERE id = ? AND chat_id = ? AND user_phone = ?')
        .get(cardIdA, chatId, canonicalA);
      const ownB = this.db
        .prepare('SELECT 1 FROM user_cards WHERE id = ? AND chat_id = ? AND user_phone = ?')
        .get(cardIdB, chatId, canonicalB);

      if (!ownA || !ownB) {
        this.db.exec('COMMIT;');
        return { status: 'invalid_ownership' };
      }

      this.db
        .prepare('UPDATE user_cards SET user_phone = ? WHERE id = ? AND chat_id = ?')
        .run(canonicalB, cardIdA, chatId);
      this.db
        .prepare('UPDATE user_cards SET user_phone = ? WHERE id = ? AND chat_id = ?')
        .run(canonicalA, cardIdB, chatId);
      this.db.exec('COMMIT;');
      return { status: 'traded' };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  buyUserCardAtomically(
    chatId: string,
    sellerPhone: string,
    buyerPhone: string,
    cardId: number,
    price: number,
    maxRolls = 3,
  ): AtomicPlayerSaleResult {
    const canonicalSeller = normalizeCanonicalUserId(sellerPhone);
    const canonicalBuyer = normalizeCanonicalUserId(buyerPhone);
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const owned = this.db
        .prepare('SELECT 1 FROM user_cards WHERE id = ? AND chat_id = ? AND user_phone = ?')
        .get(cardId, chatId, canonicalSeller);
      if (!owned) {
        this.db.exec('COMMIT;');
        return { status: 'invalid_ownership' };
      }

      const buyerState = this.getUserGachaState(chatId, canonicalBuyer, maxRolls);
      if (buyerState.coins < price) {
        this.db.exec('COMMIT;');
        return { status: 'insufficient_coins', buyerCoins: buyerState.coins };
      }

      const sellerState = this.getUserGachaState(chatId, canonicalSeller, maxRolls);
      const buyerNewCoins = buyerState.coins - price;
      const sellerNewCoins = sellerState.coins + price;

      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET coins = excluded.coins`,
        )
        .run(
          chatId,
          canonicalBuyer,
          buyerState.rollsLeft,
          buyerState.lastRollReset,
          buyerState.lastClaimAt,
          buyerNewCoins,
        );

      this.db
        .prepare(
          `INSERT INTO group_gacha_state (chat_id, user_phone, rolls_left, last_roll_reset, last_claim_at, coins)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id, user_phone) DO UPDATE SET coins = excluded.coins`,
        )
        .run(
          chatId,
          canonicalSeller,
          sellerState.rollsLeft,
          sellerState.lastRollReset,
          sellerState.lastClaimAt,
          sellerNewCoins,
        );

      this.db
        .prepare('UPDATE user_cards SET user_phone = ? WHERE id = ? AND chat_id = ? AND user_phone = ?')
        .run(canonicalBuyer, cardId, chatId, canonicalSeller);

      this.db.exec('COMMIT;');
      return { status: 'completed', buyerNewCoins, sellerNewCoins };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  // --- Admin automation rules (persistent, enforced deterministically in code) ---

  createAdminRule(params: {
    chatId: string;
    ruleType: AdminRuleType;
    targetUserId: string;
    triggerValue: string;
    thresholdCount: number;
    windowMs: number;
    actionType: AdminRuleActionType;
    actionDurationMs: number;
    createdBy: string;
    createdAt: number;
  }): AdminRuleRecord {
    const res = this.db
      .prepare(
        `INSERT INTO admin_rules (
          chat_id, rule_type, target_user_id, trigger_value, threshold_count,
          window_ms, action_type, action_duration_ms, created_by, created_at, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        params.chatId,
        params.ruleType,
        params.targetUserId,
        params.triggerValue,
        params.thresholdCount,
        params.windowMs,
        params.actionType,
        params.actionDurationMs,
        params.createdBy,
        params.createdAt,
      );
    return {
      id: Number(res.lastInsertRowid),
      chatId: params.chatId,
      ruleType: params.ruleType,
      targetUserId: params.targetUserId,
      triggerValue: params.triggerValue,
      thresholdCount: params.thresholdCount,
      windowMs: params.windowMs,
      actionType: params.actionType,
      actionDurationMs: params.actionDurationMs,
      createdBy: params.createdBy,
      createdAt: params.createdAt,
      enabled: true,
    };
  }

  listAdminRules(chatId?: string): AdminRuleRecord[] {
    type RawRuleRow = {
      id: number;
      chat_id: string;
      rule_type: string;
      target_user_id: string;
      trigger_value: string;
      threshold_count: number;
      window_ms: number;
      action_type: string;
      action_duration_ms: number;
      created_by: string;
      created_at: number;
      enabled: number;
    };

    const rows = (
      chatId
        ? this.db
            .prepare(
              `SELECT * FROM admin_rules
               WHERE enabled = 1 AND (chat_id = ? OR chat_id = '*')
               ORDER BY id ASC`,
            )
            .all(chatId)
        : this.db
            .prepare('SELECT * FROM admin_rules WHERE enabled = 1 ORDER BY id ASC')
            .all()
    ) as RawRuleRow[];

    return rows.map((r) => ({
      id: r.id,
      chatId: r.chat_id,
      ruleType: r.rule_type as AdminRuleType,
      targetUserId: r.target_user_id,
      triggerValue: r.trigger_value,
      thresholdCount: r.threshold_count,
      windowMs: r.window_ms,
      actionType: r.action_type as AdminRuleActionType,
      actionDurationMs: r.action_duration_ms,
      createdBy: r.created_by,
      createdAt: r.created_at,
      enabled: r.enabled === 1,
    }));
  }

  deleteAdminRule(ruleId: number): boolean {
    const res = this.db.prepare('DELETE FROM admin_rules WHERE id = ?').run(ruleId);
    return Number(res.changes) > 0;
  }

  // --- Command usage log (for admin `cmd_limit` rules) ---

  recordCommandUsage(chatId: string, userId: string, command: string, usedAt: number): void {
    const canonical = normalizeCanonicalUserId(userId);
    this.db
      .prepare(
        `INSERT INTO command_usage_log (chat_id, user_id, command, used_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(chatId, canonical, command.toLowerCase(), usedAt);
  }

  countCommandUsageSince(
    chatId: string,
    userId: string,
    command: string,
    sinceMs: number,
  ): number {
    const canonical = normalizeCanonicalUserId(userId);
    const row = (
      chatId === '*'
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM command_usage_log
               WHERE user_id = ? AND command = ? AND used_at >= ?`,
            )
            .get(canonical, command.toLowerCase(), sinceMs)
        : this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM command_usage_log
               WHERE chat_id = ? AND user_id = ? AND command = ? AND used_at >= ?`,
            )
            .get(chatId, canonical, command.toLowerCase(), sinceMs)
    ) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  pruneOldCommandUsageLogs(olderThanMs: number): void {
    this.db.prepare('DELETE FROM command_usage_log WHERE used_at < ?').run(olderThanMs);
  }

  // --- User reminders (cooldown alerts & scheduled bot tasks) ---

  createUserReminder(params: {
    chatId: string;
    userId: string;
    userJid: string;
    username: string;
    kind: UserReminderKind;
    message: string;
    fireAt: number;
    createdAt: number;
  }): UserReminderRecord {
    const canonical = normalizeCanonicalUserId(params.userId);
    const res = this.db
      .prepare(
        `INSERT INTO user_reminders (
          chat_id, user_id, user_jid, username, kind, message, fire_at, created_at, fired
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      .run(
        params.chatId,
        canonical,
        params.userJid,
        params.username,
        params.kind,
        params.message,
        params.fireAt,
        params.createdAt,
      );
    return {
      id: Number(res.lastInsertRowid),
      chatId: params.chatId,
      userId: canonical,
      userJid: params.userJid,
      username: params.username,
      kind: params.kind,
      message: params.message,
      fireAt: params.fireAt,
      createdAt: params.createdAt,
      fired: false,
    };
  }

  listPendingUserReminders(userId: string, chatId?: string): UserReminderRecord[] {
    const canonical = normalizeCanonicalUserId(userId);
    type RawRemRow = {
      id: number;
      chat_id: string;
      user_id: string;
      user_jid: string;
      username: string;
      kind: string;
      message: string;
      fire_at: number;
      created_at: number;
      fired: number;
    };
    const rows = (
      chatId
        ? this.db
            .prepare(
              `SELECT * FROM user_reminders
               WHERE user_id = ? AND chat_id = ? AND fired = 0
               ORDER BY fire_at ASC, id ASC`,
            )
            .all(canonical, chatId)
        : this.db
            .prepare(
              `SELECT * FROM user_reminders
               WHERE user_id = ? AND fired = 0
               ORDER BY fire_at ASC, id ASC`,
            )
            .all(canonical)
    ) as RawRemRow[];

    return rows.map((r) => ({
      id: r.id,
      chatId: r.chat_id,
      userId: r.user_id,
      userJid: r.user_jid,
      username: r.username,
      kind: r.kind as UserReminderKind,
      message: r.message,
      fireAt: r.fire_at,
      createdAt: r.created_at,
      fired: r.fired === 1,
    }));
  }

  claimDueRemindersAtomically(now: number, limit = 20): UserReminderRecord[] {
    type RawRemRow = {
      id: number;
      chat_id: string;
      user_id: string;
      user_jid: string;
      username: string;
      kind: string;
      message: string;
      fire_at: number;
      created_at: number;
      fired: number;
    };
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM user_reminders
           WHERE fired = 0 AND fire_at <= ?
           ORDER BY fire_at ASC, id ASC
           LIMIT ?`,
        )
        .all(now, limit) as RawRemRow[];

      if (rows.length > 0) {
        const ids = rows.map((r) => r.id);
        const placeholders = ids.map(() => '?').join(',');
        this.db
          .prepare(`UPDATE user_reminders SET fired = 1 WHERE id IN (${placeholders})`)
          .run(...ids);
      }

      this.db.exec('COMMIT;');
      return rows.map((r) => ({
        id: r.id,
        chatId: r.chat_id,
        userId: r.user_id,
        userJid: r.user_jid,
        username: r.username,
        kind: r.kind as UserReminderKind,
        message: r.message,
        fireAt: r.fire_at,
        createdAt: r.created_at,
        fired: true,
      }));
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  deleteUserReminder(userId: string, reminderId: number): boolean {
    const canonical = normalizeCanonicalUserId(userId);
    const res = this.db
      .prepare('DELETE FROM user_reminders WHERE id = ? AND user_id = ? AND fired = 0')
      .run(reminderId, canonical);
    return Number(res.changes) > 0;
  }

  // --- Universal persistent user/admin automations (triggers & loops across all bot functions) ---

  createUserAutomation(params: {
    chatId: string;
    ownerUserId: string;
    targetUserId: string;
    userJid?: string;
    username?: string;
    triggerType: AutomationTriggerType;
    triggerValue: string;
    delayMs: number;
    effectType: AutomationEffectType;
    effectPayload: string;
    expiresAt?: number;
    lastRunAt?: number;
    createdAt: number;
  }): UserAutomationRecord {
    const owner = normalizeCanonicalUserId(params.ownerUserId);
    const target = params.targetUserId === '*' ? '*' : normalizeCanonicalUserId(params.targetUserId);
    const userJid = params.userJid ?? `${owner}@s.whatsapp.net`;
    const username = params.username ?? owner;
    const expiresAt = params.expiresAt ?? 0;
    const lastRunAt = params.lastRunAt ?? 0;
    const res = this.db
      .prepare(
        `INSERT INTO user_automations (
          chat_id, owner_user_id, target_user_id, user_jid, username,
          trigger_type, trigger_value, delay_ms, effect_type, effect_payload,
          expires_at, last_run_at, created_at, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        params.chatId,
        owner,
        target,
        userJid,
        username,
        params.triggerType,
        params.triggerValue,
        params.delayMs,
        params.effectType,
        params.effectPayload,
        expiresAt,
        lastRunAt,
        params.createdAt,
      );

    return {
      id: Number(res.lastInsertRowid),
      chatId: params.chatId,
      ownerUserId: owner,
      targetUserId: target,
      userJid,
      username,
      triggerType: params.triggerType,
      triggerValue: params.triggerValue,
      delayMs: params.delayMs,
      effectType: params.effectType,
      effectPayload: params.effectPayload,
      expiresAt,
      lastRunAt,
      createdAt: params.createdAt,
      enabled: true,
    };
  }

  listUserAutomations(filters?: {
    chatId?: string;
    ownerUserId?: string;
    triggerType?: AutomationTriggerType;
    now?: number;
  }): UserAutomationRecord[] {
    if (typeof filters?.now === 'number' && filters.now > 0) {
      this.db
        .prepare('DELETE FROM user_automations WHERE expires_at > 0 AND expires_at <= ?')
        .run(filters.now);
    }

    type RawAutoRow = {
      id: number;
      chat_id: string;
      owner_user_id: string;
      target_user_id: string;
      user_jid: string;
      username: string;
      trigger_type: string;
      trigger_value: string;
      delay_ms: number;
      effect_type: string;
      effect_payload: string;
      expires_at: number;
      last_run_at: number;
      created_at: number;
      enabled: number;
    };

    const clauses = ['enabled = 1'];
    const args: unknown[] = [];
    if (filters?.chatId) {
      clauses.push("(chat_id = ? OR chat_id = '*')");
      args.push(filters.chatId);
    }
    if (filters?.ownerUserId) {
      clauses.push('owner_user_id = ?');
      args.push(normalizeCanonicalUserId(filters.ownerUserId));
    }
    if (filters?.triggerType) {
      clauses.push('trigger_type = ?');
      args.push(filters.triggerType);
    }

    const rows = this.db
      .prepare(`SELECT * FROM user_automations WHERE ${clauses.join(' AND ')} ORDER BY id ASC`)
      .all(...(args as string[])) as RawAutoRow[];

    return rows.map((r) => ({
      id: r.id,
      chatId: r.chat_id,
      ownerUserId: r.owner_user_id,
      targetUserId: r.target_user_id,
      userJid: r.user_jid || `${r.owner_user_id}@s.whatsapp.net`,
      username: r.username || r.owner_user_id,
      triggerType: r.trigger_type as AutomationTriggerType,
      triggerValue: r.trigger_value,
      delayMs: r.delay_ms,
      effectType: r.effect_type as AutomationEffectType,
      effectPayload: r.effect_payload,
      expiresAt: r.expires_at ?? 0,
      lastRunAt: r.last_run_at ?? 0,
      createdAt: r.created_at,
      enabled: r.enabled === 1,
    }));
  }

  updateUserAutomationLastRun(automationId: number, lastRunAt: number): void {
    this.db
      .prepare('UPDATE user_automations SET last_run_at = ? WHERE id = ?')
      .run(lastRunAt, automationId);
  }

  deleteAllUserAutomations(ownerUserId: string, chatId?: string): number {
    const owner = normalizeCanonicalUserId(ownerUserId);
    const res = chatId
      ? this.db
          .prepare('DELETE FROM user_automations WHERE owner_user_id = ? AND chat_id = ?')
          .run(owner, chatId)
      : this.db.prepare('DELETE FROM user_automations WHERE owner_user_id = ?').run(owner);
    return Number(res.changes);
  }

  deleteUserAutomation(automationId: number, ownerUserId?: string): boolean {
    if (ownerUserId) {
      const owner = normalizeCanonicalUserId(ownerUserId);
      const res = this.db
        .prepare('DELETE FROM user_automations WHERE id = ? AND owner_user_id = ?')
        .run(automationId, owner);
      return Number(res.changes) > 0;
    }
    const res = this.db.prepare('DELETE FROM user_automations WHERE id = ?').run(automationId);
    return Number(res.changes) > 0;
  }

  close(): void {
    this.db.close();
  }
}
