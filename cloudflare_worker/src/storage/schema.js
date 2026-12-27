import { parseTimezoneSpec, resolveEffectiveTimezoneSpec } from '../time.js';
import {
  D1_RAW,
  KV_STATE_KEY,
  cleanUsername,
  initializedDbs,
  normUser,
  normalizeLanguage,
  nowIso,
  parseAccountList,
  parseChatIds,
  runBatchChunked,
  utcDayString,
} from './helpers.js';

export const EXPECTED_SCHEMA_VERSION = '7';

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    account_key TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    x_user_id TEXT,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active',
    is_monitored INTEGER NOT NULL DEFAULT 1,
    last_tweet_id TEXT,
    last_checked_at TEXT,
    last_success_at TEXT,
    consecutive_errors INTEGER NOT NULL DEFAULT 0,
    consecutive_404 INTEGER NOT NULL DEFAULT 0,
    next_poll_at TEXT,
    last_error_code TEXT,
    last_error TEXT,
    sent_count INTEGER NOT NULL DEFAULT 0,
    added_at TEXT NOT NULL,
    sensitive_mode TEXT,
    media_types_override TEXT,
    include_reposts INTEGER,
    include_quotes INTEGER,
    keyword_allow_json TEXT,
    keyword_block_json TEXT,
    poll_mode TEXT NOT NULL DEFAULT 'global',
    poll_interval_sec INTEGER,
    next_scheduled_poll_at TEXT,
    last_new_tweet_at TEXT,
    empty_polls_streak INTEGER NOT NULL DEFAULT 0,
    adaptive_interval_sec INTEGER,
    include_replies INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_next_sched
    ON accounts (is_monitored, status, next_scheduled_poll_at)`,
  `CREATE TABLE IF NOT EXISTS account_daily_stats (
    account_key TEXT NOT NULL,
    day_utc TEXT NOT NULL,
    polls_count INTEGER NOT NULL DEFAULT 0,
    empty_polls INTEGER NOT NULL DEFAULT 0,
    new_tweets INTEGER NOT NULL DEFAULT 0,
    media_delivered INTEGER NOT NULL DEFAULT 0,
    errors_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_key, day_utc)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ads_day
    ON account_daily_stats (day_utc DESC)`,
  `CREATE TABLE IF NOT EXISTS recipient_chats (
    chat_id TEXT PRIMARY KEY,
    title TEXT,
    chat_type TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    allowed_accounts_json TEXT,
    added_at TEXT NOT NULL,
    thread_id INTEGER,
    topic_title TEXT,
    allowed_media_types TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sent_media (
    tweet_id TEXT NOT NULL,
    media_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    account_key TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tweet_id, media_id, chat_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sent_media_account ON sent_media (account_key)`,
  `CREATE INDEX IF NOT EXISTS idx_sent_media_created ON sent_media (created_at)`,
  `CREATE TABLE IF NOT EXISTS retry_queue (
    tweet_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    last_error_code TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS dead_letter (
    tweet_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    retry_count INTEGER NOT NULL,
    last_error_code TEXT,
    last_error TEXT,
    failed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS backfill_jobs (
    job_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    username TEXT NOT NULL,
    requested_count INTEGER NOT NULL,
    delivered_count INTEGER NOT NULL DEFAULT 0,
    cursor TEXT,
    status TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    notify_chat_id TEXT,
    force_resend INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    completed_reason TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS poll_runs (
    run_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    accounts_total INTEGER NOT NULL DEFAULT 0,
    failed_accounts_json TEXT NOT NULL DEFAULT '[]',
    fetched INTEGER NOT NULL DEFAULT 0,
    delivered INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    deferred INTEGER NOT NULL DEFAULT 0,
    subrequests_used INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS error_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    run_id TEXT,
    component TEXT NOT NULL,
    account_key TEXT,
    tweet_id TEXT,
    chat_id TEXT,
    error_code TEXT NOT NULL,
    reason TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_error_logs_ts ON error_logs (ts)`,
  `CREATE INDEX IF NOT EXISTS idx_error_logs_account ON error_logs (account_key)`,
  `CREATE INDEX IF NOT EXISTS idx_poll_runs_started ON poll_runs (started_at)`,
  `CREATE TABLE IF NOT EXISTS poll_locks (
    lock_name TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    source TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alert_cooldowns (
    alert_key TEXT PRIMARY KEY,
    last_sent_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pending_tweets (
    tweet_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    username TEXT NOT NULL,
    source_provider TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TEXT,
    claimed_by TEXT,
    claimed_until TEXT,
    last_error_code TEXT,
    last_error TEXT,
    discovered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pending_next_retry
    ON pending_tweets (next_retry_at)`,
  `CREATE TABLE IF NOT EXISTS provider_metrics (
    provider_name TEXT PRIMARY KEY,
    total_requests INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    empty_200_count INTEGER NOT NULL DEFAULT 0,
    bad_schema_count INTEGER NOT NULL DEFAULT 0,
    total_latency_ms INTEGER NOT NULL DEFAULT 0,
    last_success_at TEXT,
    last_failure_at TEXT,
    last_error_code TEXT,
    updated_at TEXT NOT NULL
  )`,
];

async function ensureAdditiveColumns(db) {
  const accountCols = [
    ['sensitive_mode', 'TEXT'],
    ['media_types_override', 'TEXT'],
    ['include_reposts', 'INTEGER'],
    ['include_quotes', 'INTEGER'],
    ['keyword_allow_json', 'TEXT'],
    ['keyword_block_json', 'TEXT'],
    ['poll_mode', "TEXT NOT NULL DEFAULT 'global'"],
    ['poll_interval_sec', 'INTEGER'],
    ['next_scheduled_poll_at', 'TEXT'],
    ['last_new_tweet_at', 'TEXT'],
    ['empty_polls_streak', 'INTEGER NOT NULL DEFAULT 0'],
    ['adaptive_interval_sec', 'INTEGER'],
    ['include_replies', 'INTEGER'],
  ];
  const chatCols = [
    ['thread_id', 'INTEGER'],
    ['topic_title', 'TEXT'],
    ['allowed_media_types', 'TEXT'],
  ];
  const backfillCols = [
    ['notify_chat_id', 'TEXT'],
    ['force_resend', 'INTEGER NOT NULL DEFAULT 0'],
    ['skipped_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['completed_reason', 'TEXT'],
  ];

  const accInfo = await db.prepare('PRAGMA table_info(accounts)').all();
  const accNames = new Set((accInfo?.results || []).map((r) => r.name));
  for (const [col, type] of accountCols) {
    if (!accNames.has(col)) {
      await db.prepare(`ALTER TABLE accounts ADD COLUMN ${col} ${type}`).run();
    }
  }

  const chatInfo = await db.prepare('PRAGMA table_info(recipient_chats)').all();
  const chatNames = new Set((chatInfo?.results || []).map((r) => r.name));
  for (const [col, type] of chatCols) {
    if (!chatNames.has(col)) {
      await db.prepare(`ALTER TABLE recipient_chats ADD COLUMN ${col} ${type}`).run();
    }
  }

  const bfInfo = await db.prepare('PRAGMA table_info(backfill_jobs)').all();
  const bfNames = new Set((bfInfo?.results || []).map((r) => r.name));
  for (const [col, type] of backfillCols) {
    if (!bfNames.has(col)) {
      await db.prepare(`ALTER TABLE backfill_jobs ADD COLUMN ${col} ${type}`).run();
    }
  }

  await db
    .prepare(
      'CREATE INDEX IF NOT EXISTS idx_accounts_next_sched ON accounts (is_monitored, status, next_scheduled_poll_at)'
    )
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_ads_day ON account_daily_stats (day_utc DESC)')
    .run();
  await db
    .prepare('CREATE INDEX IF NOT EXISTS idx_pending_next_retry ON pending_tweets (next_retry_at)')
    .run();
}

export async function ensureSchema(db) {
  if (!db) throw new Error('Missing D1 binding STATE_DB');
  const rawDb = db[D1_RAW] || db;
  if (initializedDbs.has(rawDb)) return;
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
    if (row?.value === EXPECTED_SCHEMA_VERSION) {
      initializedDbs.add(rawDb);
      return;
    }
  } catch {
    // Table may not exist yet on fresh DB — fall through to full DDL bootstrap.
  }
  await db.batch(SCHEMA_STATEMENTS.map((stmt) => db.prepare(stmt)));
  await ensureAdditiveColumns(db);
  await setSetting(db, 'schema_version', EXPECTED_SCHEMA_VERSION);
  initializedDbs.add(rawDb);
}

export async function recordDailyD1Writes(db, rowsWritten, nowMs = Date.now()) {
  const delta = Math.max(0, Math.floor(Number(rowsWritten) || 0));
  if (!db || delta === 0) return { day: utcDayString(nowMs), rowsWritten: 0 };
  const day = utcDayString(nowMs);
  let prev = 0;
  try {
    const raw = await getSetting(db, 'daily_d1_writes');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.day === day && Number.isFinite(Number(parsed.rowsWritten))) {
        prev = Math.max(0, Math.floor(Number(parsed.rowsWritten)));
      }
    }
  } catch {
    prev = 0;
  }
  const total = prev + delta;
  await setSetting(db, 'daily_d1_writes', JSON.stringify({ day, rowsWritten: total }));
  return { day, rowsWritten: total };
}

export async function getDailyD1Writes(db, nowMs = Date.now()) {
  const day = utcDayString(nowMs);
  if (!db) return { day, rowsWritten: 0 };
  try {
    const raw = await getSetting(db, 'daily_d1_writes');
    if (!raw) return { day, rowsWritten: 0 };
    const parsed = JSON.parse(raw);
    if (parsed && parsed.day === day && Number.isFinite(Number(parsed.rowsWritten))) {
      return { day, rowsWritten: Math.max(0, Math.floor(Number(parsed.rowsWritten))) };
    }
  } catch {
    // ignore malformed counter
  }
  return { day, rowsWritten: 0 };
}

export async function getSetting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(db, key, value) {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, String(value), nowIso())
    .run();
}

export async function migrateFromKvIfNeeded(db, kv) {
  if (!kv) return { migrated: false };
  const already = await getSetting(db, 'kv_migrated_v1');
  if (already === 'true') return { migrated: false };

  const raw = await kv.get(KV_STATE_KEY, { type: 'json' });
  const ts = nowIso();
  if (!raw || typeof raw !== 'object') {
    await setSetting(db, 'kv_migrated_v1', 'true');
    return { migrated: false, emptyKv: true };
  }

  const stmts = [];
  if (typeof raw.settings?.sendAsDocument === 'boolean') {
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind('send_as_document', raw.settings.sendAsDocument ? 'true' : 'false', ts)
    );
  }
  const lang = normalizeLanguage(raw.settings?.language);
  if (lang) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind('language', lang, ts)
    );
  }

  const targetAccounts = Array.isArray(raw.targetAccounts) ? parseAccountList(raw.targetAccounts) : null;
  const targetSet = targetAccounts ? new Set(targetAccounts.map((u) => normUser(u))) : null;
  const rawAccounts = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {};

  if (targetAccounts) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind('accounts_seeded', 'true', ts)
    );
    for (const username of targetAccounts) {
      const key = normUser(username);
      const info = rawAccounts[key] || {};
      stmts.push(
        db
          .prepare(
            `INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, last_error, sent_count, added_at)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(account_key) DO NOTHING`
          )
          .bind(
            key,
            cleanUsername(info.username || username),
            info.lastTweetId ? String(info.lastTweetId) : null,
            info.lastCheckedAt || null,
            info.lastError || null,
            Number(info.sentCount) || 0,
            info.lastCheckedAt || ts
          )
      );
    }
  }

  for (const [key, info] of Object.entries(rawAccounts)) {
    if (!info || typeof info !== 'object') continue;
    const normKey = normUser(key);
    const isMonitored = targetSet ? (targetSet.has(normKey) ? 1 : 0) : 1;
    stmts.push(
      db
        .prepare(
          `INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, last_error, sent_count, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_key) DO UPDATE SET
             last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
             last_checked_at = COALESCE(excluded.last_checked_at, accounts.last_checked_at),
             last_error = excluded.last_error,
             sent_count = MAX(accounts.sent_count, excluded.sent_count)`
        )
        .bind(
          normKey,
          cleanUsername(info.username || key),
          isMonitored,
          info.lastTweetId ? String(info.lastTweetId) : null,
          info.lastCheckedAt || null,
          info.lastError || null,
          Number(info.sentCount) || 0,
          info.lastCheckedAt || ts
        )
    );
  }

  const recipientChats = Array.isArray(raw.recipientChats) ? parseChatIds(raw.recipientChats) : null;
  if (recipientChats) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind('recipients_seeded', 'true', ts)
    );
    for (const chatId of recipientChats) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO recipient_chats (chat_id, status, added_at)
             VALUES (?, 'active', ?)
             ON CONFLICT(chat_id) DO NOTHING`
          )
          .bind(chatId, ts)
      );
    }
  }

  const sentMedia = raw.sentMedia && typeof raw.sentMedia === 'object' ? raw.sentMedia : {};
  let mediaCount = 0;
  for (const [compoundKey, entry] of Object.entries(sentMedia)) {
    const sep = compoundKey.indexOf(':');
    if (sep <= 0) continue;
    const tweetId = compoundKey.slice(0, sep);
    const mediaId = compoundKey.slice(sep + 1);
    const accountKey = normUser(entry?.account || '');
    const status = String(entry?.status || 'sent');
    const createdAt = String(entry?.at || ts);
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
           VALUES (?, ?, '*', ?, ?, ?)`
        )
        .bind(tweetId, mediaId, accountKey, status, createdAt)
    );
    mediaCount++;
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind('kv_migrated_v1', 'true', ts)
  );

  await runBatchChunked(db, stmts);
  return {
    migrated: true,
    accountsCount: targetAccounts ? targetAccounts.length : Object.keys(rawAccounts).length,
    mediaCount,
  };
}

export async function initStorage(env) {
  const db = env?.STATE_DB;
  if (!db) throw new Error('Missing D1 binding STATE_DB');
  await ensureSchema(db);
  await migrateFromKvIfNeeded(db, env?.STATE_KV);
  return db;
}
