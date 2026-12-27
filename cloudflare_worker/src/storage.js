import {
  DEFAULT_CONTENT_TYPES,
  VALID_CONTENT_TYPES,
  isNewerId,
  parseContentTypes,
} from './providers/contract.js';
import {
  DEFAULT_POLL_INTERVAL_SEC,
  clampPollIntervalSec,
  computeStaggeredSchedule,
} from './scheduler.js';
import { parseTimezoneSpec, resolveEffectiveTimezoneSpec } from './time.js';

const KV_STATE_KEY = 'state:v1';
const MAX_SENT_ENTRIES = 50000;
const EXPORT_DEFAULT_SENT_ENTRIES = 5000;
const ERROR_BACKOFF_MINUTES = [15, 60, 360, 1440]; // 15m -> 1h -> 6h -> 24h
const RETRY_BACKOFF_MINUTES = [5, 15, 30, 60, 120];

const initializedDbs = new WeakSet();
const D1_RAW = Symbol('d1_raw');

export const EXPECTED_SCHEMA_VERSION = '7';

/**
 * Lightweight D1 wrapper that accumulates real meta.rows_written / meta.rows_read
 * returned by Cloudflare D1 without altering storage function signatures.
 */
export function createTrackedD1(db, counter = { rowsWritten: 0, rowsRead: 0 }) {
  if (!db) return db;
  const raw = db[D1_RAW] || db;
  const recordMeta = (res) => {
    const meta = res?.meta;
    if (!meta) return;
    const rw = Number(meta.rows_written);
    if (Number.isFinite(rw) && rw > 0) counter.rowsWritten += rw;
    const rr = Number(meta.rows_read);
    if (Number.isFinite(rr) && rr > 0) counter.rowsRead += rr;
  };
  const wrapStmt = (stmt) =>
    new Proxy(stmt, {
      get(target, prop) {
        const val = target[prop];
        if (prop === 'bind') {
          return (...args) => wrapStmt(val.apply(target, args));
        }
        if (prop === 'run' || prop === 'first' || prop === 'all' || prop === 'raw') {
          return async (...args) => {
            const res = await val.apply(target, args);
            recordMeta(res);
            return res;
          };
        }
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === D1_RAW) return raw;
      const val = target[prop];
      if (prop === 'prepare') {
        return (...args) => wrapStmt(val.apply(target, args));
      }
      if (prop === 'batch') {
        return async (stmts) => {
          const results = await val.apply(target, [stmts]);
          if (Array.isArray(results)) {
            for (const r of results) recordMeta(r);
          }
          return results;
        };
      }
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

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

function nowIso() {
  return new Date().toISOString();
}

export function utcDayString(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcDayCutoff(days = 7, nowMs = Date.now()) {
  const safeDays = Math.max(1, Math.floor(Number(days) || 7));
  return utcDayString(nowMs - (safeDays - 1) * 86400 * 1000);
}

export function normUser(username) {
  return String(username || '').trim().replace(/^@+/, '').toLowerCase();
}

export function cleanUsername(username) {
  return String(username || '').trim().replace(/^@+/, '');
}

export function parseAccountList(raw) {
  const seen = new Set();
  const list = [];
  const items = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const part of items) {
    const clean = cleanUsername(part);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
  }
  return list;
}

export function normalizeLanguage(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'en' || val === 'english') return 'en';
  if (val === 'vi' || val === 'vn' || val === 'vietnamese') return 'vi';
  return null;
}

export function parseRecipientTarget(raw) {
  const str = String(raw || '').trim();
  const match = /^(-?\d+)(?:_(\d+))?$/.exec(str);
  if (!match) return { targetKey: str, chatId: str, threadId: null, valid: false };
  const chatId = match[1];
  const threadId = match[2] ? Number(match[2]) : null;
  const targetKey = threadId !== null && Number.isFinite(threadId) && threadId > 0 ? `${chatId}_${threadId}` : chatId;
  return {
    targetKey,
    chatId,
    threadId: threadId !== null && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
    valid: true,
  };
}

export function formatRecipientTarget(chatId, threadId = null) {
  const cid = String(chatId || '').trim();
  const tid = Number(threadId);
  if (Number.isInteger(tid) && tid > 0) return `${cid}_${tid}`;
  return cid;
}

export function parseChatIds(raw) {
  const seen = new Set();
  const list = [];
  const items = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const part of items) {
    const parsed = parseRecipientTarget(part);
    if (!parsed.valid || seen.has(parsed.targetKey)) continue;
    seen.add(parsed.targetKey);
    list.push(parsed.targetKey);
  }
  return list;
}

export function normalizeSensitiveMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'off' || val === 'false' || val === '0' || val === 'none') return 'off';
  if (val === 'on' || val === 'true' || val === '1' || val === 'spoiler' || val === 'blur') return 'on';
  if (val === 'skip' || val === 'ignore' || val === 'drop' || val === 'hide') return 'skip';
  return null;
}

export function parseKeywordList(raw) {
  if (raw === null || raw === undefined || raw === '') return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw.split(',');
    }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  const out = [];
  for (const item of parsed) {
    const kw = String(item || '').trim().toLowerCase();
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
  }
  return out;
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseAllowedAccounts(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set();
  const list = [];
  for (const item of parsed) {
    const key = normUser(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push(key);
  }
  return list;
}

function formatAccountRow(row) {
  if (!row) return null;
  return {
    ...row,
    accountKey: normUser(row.account_key),
    xUserId: row.x_user_id || null,
    aliases: parseJsonArray(row.aliases_json),
    status: row.status || 'active',
    lastSuccessAt: row.last_success_at || null,
    consecutiveErrors: Number(row.consecutive_errors) || 0,
    isMonitored: Number(row.is_monitored) === 1,
    sensitiveMode: normalizeSensitiveMode(row.sensitive_mode),
    mediaTypesOverride: row.media_types_override || null,
    includeReposts: row.include_reposts === null || row.include_reposts === undefined ? null : Number(row.include_reposts) === 1,
    includeReplies: row.include_replies === null || row.include_replies === undefined ? null : Number(row.include_replies) === 1,
    includeQuotes: row.include_quotes === null || row.include_quotes === undefined ? null : Number(row.include_quotes) === 1,
    keywordAllow: row.keyword_allow_json ? parseKeywordList(row.keyword_allow_json) : null,
    keywordBlock: row.keyword_block_json ? parseKeywordList(row.keyword_block_json) : null,
    pollMode: row.poll_mode === 'fixed' ? 'fixed' : row.poll_mode === 'adaptive' ? 'adaptive' : 'global',
    pollIntervalSec:
      row.poll_interval_sec !== null && row.poll_interval_sec !== undefined
        ? Number(row.poll_interval_sec) || null
        : null,
    nextScheduledPollAt: row.next_scheduled_poll_at || null,
    lastNewTweetAt: row.last_new_tweet_at || null,
    emptyPollsStreak: Number(row.empty_polls_streak) || 0,
    adaptiveIntervalSec:
      row.adaptive_interval_sec !== null && row.adaptive_interval_sec !== undefined
        ? Number(row.adaptive_interval_sec) || null
        : null,
  };
}

export async function resolveAccountRow(db, accountKeyOrUsername) {
  const key = normUser(accountKeyOrUsername);
  if (!key) return null;
  const direct = await db
    .prepare('SELECT * FROM accounts WHERE account_key = ? LIMIT 1')
    .bind(key)
    .first();
  if (direct) return formatAccountRow(direct);

  const byUsername = await db
    .prepare('SELECT * FROM accounts WHERE LOWER(username) = ? LIMIT 1')
    .bind(key)
    .first();
  if (byUsername) return formatAccountRow(byUsername);

  // Check aliases_json for renamed handles (#3)
  const allAliasRows = await db
    .prepare("SELECT * FROM accounts WHERE aliases_json IS NOT NULL AND aliases_json != '[]'")
    .all();
  for (const row of allAliasRows?.results || []) {
    const aliases = parseJsonArray(row.aliases_json);
    if (aliases.some((a) => normUser(a) === key)) {
      return formatAccountRow(row);
    }
  }
  return null;
}

export async function resolveAccountKey(db, accountKeyOrUsername) {
  const row = await resolveAccountRow(db, accountKeyOrUsername);
  if (row?.accountKey) return row.accountKey;
  return normUser(accountKeyOrUsername);
}

async function runBatchChunked(db, stmts, chunkSize = 50) {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    if (chunk.length) {
      await db.batch(chunk);
    }
  }
}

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

export async function seedAccountsIfNeeded(db, env) {
  const seeded = await getSetting(db, 'accounts_seeded');
  if (seeded === 'true') return;
  const envAccounts = parseAccountList(env?.TARGET_ACCOUNTS);
  const ts = nowIso();
  const stmts = envAccounts.map((username) =>
    db
      .prepare(
        `INSERT INTO accounts (account_key, username, is_monitored, added_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(account_key) DO UPDATE SET is_monitored = 1`
      )
      .bind(normUser(username), username, ts)
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('accounts_seeded', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(ts)
  );
  await runBatchChunked(db, stmts);
}

export async function seedRecipientsIfNeeded(db, env) {
  const seeded = await getSetting(db, 'recipients_seeded');
  if (seeded === 'true') return;
  const envChats = parseChatIds(env?.TELEGRAM_CHAT_ID);
  const ts = nowIso();
  const stmts = envChats.map((chatId) =>
    db
      .prepare(
        `INSERT INTO recipient_chats (chat_id, status, added_at)
         VALUES (?, 'active', ?)
         ON CONFLICT(chat_id) DO NOTHING`
      )
      .bind(chatId, ts)
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('recipients_seeded', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(ts)
  );
  await runBatchChunked(db, stmts);
}

export async function getEffectiveAccounts(db, env) {
  const seeded = await getSetting(db, 'accounts_seeded');
  if (seeded !== 'true') {
    return parseAccountList(env?.TARGET_ACCOUNTS);
  }
  const res = await db
    .prepare('SELECT username FROM accounts WHERE is_monitored = 1 ORDER BY added_at ASC, account_key ASC')
    .all();
  return (res?.results || []).map((r) => r.username);
}

export async function getPollableAccounts(db, env, { ignoreSchedule = false } = {}) {
  await seedAccountsIfNeeded(db, env);
  const nowStr = nowIso();
  const sql = ignoreSchedule
    ? `SELECT account_key, username, x_user_id, status, last_success_at, consecutive_errors,
              sensitive_mode, media_types_override,
              include_reposts, include_quotes, keyword_allow_json, keyword_block_json,
              poll_mode, poll_interval_sec, next_scheduled_poll_at, last_new_tweet_at,
              empty_polls_streak, adaptive_interval_sec
       FROM accounts
       WHERE is_monitored = 1
         AND status != 'paused'
         AND (next_poll_at IS NULL OR next_poll_at <= ?)
       ORDER BY COALESCE(last_checked_at, '') ASC, added_at ASC, account_key ASC`
    : `SELECT account_key, username, x_user_id, status, last_success_at, consecutive_errors,
              sensitive_mode, media_types_override,
              include_reposts, include_quotes, keyword_allow_json, keyword_block_json,
              poll_mode, poll_interval_sec, next_scheduled_poll_at, last_new_tweet_at,
              empty_polls_streak, adaptive_interval_sec
       FROM accounts
       WHERE is_monitored = 1
         AND status != 'paused'
         AND (next_poll_at IS NULL OR next_poll_at <= ?)
         AND (next_scheduled_poll_at IS NULL OR next_scheduled_poll_at <= ?)
       ORDER BY COALESCE(last_checked_at, '') ASC, added_at ASC, account_key ASC`;
  const stmt = ignoreSchedule ? db.prepare(sql).bind(nowStr) : db.prepare(sql).bind(nowStr, nowStr);
  const res = await stmt.all();
  return (res?.results || []).map((r) => ({
    accountKey: normUser(r.account_key),
    username: r.username,
    xUserId: r.x_user_id || null,
    status: r.status || 'active',
    lastSuccessAt: r.last_success_at || null,
    consecutiveErrors: Number(r.consecutive_errors) || 0,
    sensitiveMode: normalizeSensitiveMode(r.sensitive_mode),
    mediaTypesOverride: r.media_types_override || null,
    includeReposts: r.include_reposts === null || r.include_reposts === undefined ? null : Number(r.include_reposts) === 1,
    includeQuotes: r.include_quotes === null || r.include_quotes === undefined ? null : Number(r.include_quotes) === 1,
    keywordAllow: r.keyword_allow_json ? parseKeywordList(r.keyword_allow_json) : null,
    keywordBlock: r.keyword_block_json ? parseKeywordList(r.keyword_block_json) : null,
    pollMode: r.poll_mode === 'fixed' ? 'fixed' : r.poll_mode === 'adaptive' ? 'adaptive' : 'global',
    pollIntervalSec:
      r.poll_interval_sec !== null && r.poll_interval_sec !== undefined ? Number(r.poll_interval_sec) || null : null,
    nextScheduledPollAt: r.next_scheduled_poll_at || null,
    lastNewTweetAt: r.last_new_tweet_at || null,
    emptyPollsStreak: Number(r.empty_polls_streak) || 0,
    adaptiveIntervalSec:
      r.adaptive_interval_sec !== null && r.adaptive_interval_sec !== undefined
        ? Number(r.adaptive_interval_sec) || null
        : null,
  }));
}

export async function hasPendingCronWork(db, nowMs = Date.now()) {
  const seeded = await getSetting(db, 'accounts_seeded');
  if (seeded !== 'true') {
    return { idle: false, reason: 'not_seeded' };
  }
  const nowStr = new Date(nowMs).toISOString();
  const [dueAccount, dueRetry, duePending, activeBackfills] = await Promise.all([
    db
      .prepare(
        `SELECT 1 AS hit FROM accounts
         WHERE is_monitored = 1
           AND status != 'paused'
           AND (next_poll_at IS NULL OR next_poll_at <= ?)
           AND (next_scheduled_poll_at IS NULL OR next_scheduled_poll_at <= ?)
         LIMIT 1`
      )
      .bind(nowStr, nowStr)
      .first(),
    db
      .prepare(
        `SELECT 1 AS hit FROM retry_queue
         WHERE next_retry_at IS NULL OR next_retry_at <= ?
         LIMIT 1`
      )
      .bind(nowStr)
      .first(),
    db
      .prepare(
        `SELECT 1 AS hit FROM pending_tweets p
         JOIN accounts a ON a.account_key = p.account_key
         WHERE a.is_monitored = 1
           AND a.status != 'paused'
           AND (p.next_retry_at IS NULL OR p.next_retry_at <= ?)
           AND (p.claimed_until IS NULL OR p.claimed_until <= ?)
         LIMIT 1`
      )
      .bind(nowStr, nowStr)
      .first(),
    db
      .prepare(
        `SELECT job_id FROM backfill_jobs
         WHERE status IN ('queued', 'running')
         LIMIT 10`
      )
      .all(),
  ]);
  let activeBackfill = false;
  const bfRows = activeBackfills?.results || [];
  for (const row of bfRows) {
    if (await isBackfillJobDue(db, row.job_id, nowMs)) {
      activeBackfill = true;
      break;
    }
  }
  if (dueAccount || dueRetry || duePending || activeBackfill) {
    return {
      idle: false,
      dueAccount: Boolean(dueAccount),
      dueRetry: Boolean(dueRetry),
      duePending: Boolean(duePending),
      activeBackfill,
    };
  }
  return { idle: true };
}

export async function touchAccountChecked(db, accountKeyOrUsername, { nextScheduledPollAt = undefined } = {}) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  if (nextScheduledPollAt !== undefined) {
    await db
      .prepare('UPDATE accounts SET last_checked_at = ?, next_scheduled_poll_at = ? WHERE account_key = ?')
      .bind(nowIso(), nextScheduledPollAt, key)
      .run();
    return;
  }
  await db
    .prepare('UPDATE accounts SET last_checked_at = ? WHERE account_key = ?')
    .bind(nowIso(), key)
    .run();
}

export async function getAccountRow(db, username) {
  return resolveAccountRow(db, username);
}

export async function findAccountByXUserId(db, xUserId) {
  if (!xUserId) return null;
  const row = await db
    .prepare('SELECT * FROM accounts WHERE x_user_id = ? LIMIT 1')
    .bind(String(xUserId))
    .first();
  return formatAccountRow(row);
}

export async function addTargetAccount(db, env, username, meta = {}) {
  const clean = cleanUsername(username);
  if (!clean) {
    return { added: false, username: clean, accounts: await getEffectiveAccounts(db, env) };
  }
  await seedAccountsIfNeeded(db, env);
  const key = normUser(clean);
  const xUserId = meta.xUserId ? String(meta.xUserId) : null;

  if (xUserId) {
    const byId = await findAccountByXUserId(db, xUserId);
    if (byId && byId.isMonitored && byId.account_key !== key) {
      return {
        added: false,
        reason: 'duplicate_id',
        existingUsername: byId.username,
        username: clean,
        accounts: await getEffectiveAccounts(db, env),
      };
    }
  }

  const existing = await db
    .prepare('SELECT account_key, is_monitored FROM accounts WHERE account_key = ?')
    .bind(key)
    .first();

  if (existing && Number(existing.is_monitored) === 1) {
    return { added: false, reason: 'exists', username: clean, accounts: await getEffectiveAccounts(db, env) };
  }

  const ts = nowIso();
  if (existing) {
    await db
      .prepare(
        `UPDATE accounts
         SET username = ?, is_monitored = 1, status = 'active',
             x_user_id = COALESCE(?, x_user_id),
             next_poll_at = NULL, next_scheduled_poll_at = NULL,
             empty_polls_streak = 0, adaptive_interval_sec = NULL,
             consecutive_errors = 0, consecutive_404 = 0
         WHERE account_key = ?`
      )
      .bind(clean, xUserId, key)
      .run();
  } else {
    await db
      .prepare(
        `INSERT INTO accounts (account_key, username, x_user_id, status, is_monitored, added_at)
         VALUES (?, ?, ?, 'active', 1, ?)`
      )
      .bind(key, clean, xUserId, ts)
      .run();
  }

  return { added: true, username: clean, accounts: await getEffectiveAccounts(db, env) };
}

export async function listMonitoredAccountsWithMeta(db, env) {
  await seedAccountsIfNeeded(db, env);
  const res = await db
    .prepare(
      `SELECT account_key, username, status, sent_count, last_tweet_id,
              last_error_code, last_error, last_checked_at
       FROM accounts
       WHERE is_monitored = 1
       ORDER BY added_at ASC, account_key ASC`
    )
    .all();
  return (res?.results || []).map((r) => ({
    accountKey: normUser(r.account_key),
    username: r.username,
    status: r.status || 'active',
    sentCount: Number(r.sent_count) || 0,
    lastTweetId: r.last_tweet_id || null,
    lastErrorCode: r.last_error_code || null,
    lastError: r.last_error || null,
    lastCheckedAt: r.last_checked_at || null,
  }));
}

export async function removeTargetAccount(db, env, username) {
  await seedAccountsIfNeeded(db, env);
  const key = await resolveAccountKey(db, username);
  const result = await db
    .prepare('UPDATE accounts SET is_monitored = 0 WHERE account_key = ? AND is_monitored = 1')
    .bind(key)
    .run();
  const removed = Number(result?.meta?.changes || 0) > 0;

  if (removed && key) {
    const chatsRes = await db
      .prepare('SELECT chat_id, allowed_accounts_json FROM recipient_chats WHERE allowed_accounts_json IS NOT NULL')
      .all();
    const stmts = [];
    for (const row of chatsRes?.results || []) {
      const current = parseAllowedAccounts(row.allowed_accounts_json);
      if (current === null || !current.includes(key)) continue;
      // Always keep JSON array (even '[]') — NEVER revert to NULL to avoid flooding unrelated accounts.
      const filtered = current.filter((k) => k !== key);
      stmts.push(
        db
          .prepare('UPDATE recipient_chats SET allowed_accounts_json = ? WHERE chat_id = ?')
          .bind(JSON.stringify(filtered), String(row.chat_id))
      );
    }
    if (stmts.length) {
      await runBatchChunked(db, stmts);
    }
  }

  return { removed, accounts: await getEffectiveAccounts(db, env) };
}

export async function setAccountStatus(
  db,
  username,
  status,
  { lastError = undefined, lastErrorCode = undefined, nextPollAt = undefined, resetErrors = false } = {}
) {
  const key = await resolveAccountKey(db, username);
  const row = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind(key).first();
  if (!row) return { updated: false };

  const newErrors = resetErrors ? 0 : Number(row.consecutive_errors) || 0;
  const new404 = resetErrors ? 0 : Number(row.consecutive_404) || 0;
  const newNextPoll = nextPollAt === undefined ? (resetErrors ? null : row.next_poll_at) : nextPollAt;
  const newNextSched = resetErrors ? null : row.next_scheduled_poll_at || null;
  const newEmptyStreak = resetErrors ? 0 : Number(row.empty_polls_streak) || 0;
  const newAdaptiveIv = resetErrors ? null : row.adaptive_interval_sec ?? null;
  const newErr = lastError === undefined ? (resetErrors ? null : row.last_error) : lastError;
  const newErrCode = lastErrorCode === undefined ? (resetErrors ? null : row.last_error_code) : lastErrorCode;

  await db
    .prepare(
      `UPDATE accounts
       SET status = ?, consecutive_errors = ?, consecutive_404 = ?,
           next_poll_at = ?, next_scheduled_poll_at = ?,
           empty_polls_streak = ?, adaptive_interval_sec = ?,
           last_error = ?, last_error_code = ?
       WHERE account_key = ?`
    )
    .bind(
      status,
      newErrors,
      new404,
      newNextPoll,
      newNextSched,
      newEmptyStreak,
      newAdaptiveIv,
      newErr,
      newErrCode,
      key
    )
    .run();
  return { updated: true, username: row.username, status, accountKey: key };
}

export async function recordAccountSuccess(
  db,
  accountKeyOrUsername,
  {
    lastTweetId = null,
    xUserId = null,
    canonicalUsername = null,
    incrementSent = 0,
    nextScheduledPollAt = undefined,
    lastNewTweetAt = undefined,
    emptyPollsStreak = undefined,
    adaptiveIntervalSec = undefined,
  } = {}
) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const ts = nowIso();
  const inc = Math.max(0, Number(incrementSent) || 0);
  const existing = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind(key).first();

  let renamedFrom = null;
  let finalUsername = canonicalUsername ? cleanUsername(canonicalUsername) : existing?.username || cleanUsername(accountKeyOrUsername);
  if (!canonicalUsername && existing?.username === key) {
    const rawClean = cleanUsername(accountKeyOrUsername);
    if (rawClean && rawClean.toLowerCase() === key && rawClean !== key) {
      finalUsername = rawClean;
    }
  }
  let aliases = existing ? parseJsonArray(existing.aliases_json) : [];

  if (existing && canonicalUsername && existing.username.toLowerCase() !== canonicalUsername.toLowerCase()) {
    renamedFrom = existing.username;
    if (!aliases.some((a) => a.toLowerCase() === renamedFrom.toLowerCase())) {
      aliases.push(renamedFrom);
    }
  }

  const nextSchedVal =
    nextScheduledPollAt === undefined ? existing?.next_scheduled_poll_at || null : nextScheduledPollAt;
  const lastNewVal = lastNewTweetAt === undefined ? existing?.last_new_tweet_at || null : lastNewTweetAt;
  const isAdaptiveUpdate = emptyPollsStreak !== undefined || adaptiveIntervalSec !== undefined ? 1 : 0;
  const streakVal =
    emptyPollsStreak === undefined ? Number(existing?.empty_polls_streak) || 0 : Math.max(0, Math.floor(Number(emptyPollsStreak) || 0));
  const adaptiveIvVal =
    adaptiveIntervalSec === undefined
      ? existing?.adaptive_interval_sec ?? null
      : adaptiveIntervalSec === null
        ? null
        : clampPollIntervalSec(adaptiveIntervalSec, DEFAULT_POLL_INTERVAL_SEC);

  const existingLastId = existing?.last_tweet_id ? String(existing.last_tweet_id) : null;
  const incomingLastId = lastTweetId !== null && lastTweetId !== undefined ? String(lastTweetId) : null;
  const finalLastId =
    incomingLastId && existingLastId
      ? isNewerId(incomingLastId, existingLastId)
        ? incomingLastId
        : existingLastId
      : incomingLastId || existingLastId;

  await db
    .prepare(
      `INSERT INTO accounts (
        account_key, username, x_user_id, aliases_json, status, is_monitored,
        last_tweet_id, last_checked_at, last_success_at, consecutive_errors,
        consecutive_404, next_poll_at, next_scheduled_poll_at, last_new_tweet_at,
        empty_polls_streak, adaptive_interval_sec,
        last_error_code, last_error, sent_count, added_at
      ) VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?, 0, 0, NULL, ?, ?, 0, NULL, NULL, NULL, ?, ?)
      ON CONFLICT(account_key) DO UPDATE SET
        username = excluded.username,
        x_user_id = COALESCE(excluded.x_user_id, accounts.x_user_id),
        aliases_json = excluded.aliases_json,
        status = CASE WHEN accounts.status = 'paused' THEN 'paused' ELSE 'active' END,
        last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
        last_checked_at = excluded.last_checked_at,
        last_success_at = excluded.last_success_at,
        consecutive_errors = 0,
        consecutive_404 = 0,
        next_poll_at = NULL,
        next_scheduled_poll_at = CASE
          WHEN ? = 1 AND accounts.poll_mode != 'adaptive' THEN accounts.next_scheduled_poll_at
          ELSE excluded.next_scheduled_poll_at
        END,
        last_new_tweet_at = COALESCE(excluded.last_new_tweet_at, accounts.last_new_tweet_at),
        empty_polls_streak = CASE
          WHEN ? = 1 AND accounts.poll_mode = 'adaptive' THEN ?
          ELSE accounts.empty_polls_streak
        END,
        adaptive_interval_sec = CASE
          WHEN ? = 1 AND accounts.poll_mode = 'adaptive' THEN ?
          ELSE accounts.adaptive_interval_sec
        END,
        last_error_code = NULL,
        last_error = NULL,
        sent_count = accounts.sent_count + ?`
    )
    .bind(
      key,
      finalUsername,
      xUserId ? String(xUserId) : null,
      JSON.stringify(aliases),
      finalLastId,
      ts,
      ts,
      nextSchedVal,
      lastNewVal,
      inc,
      ts,
      isAdaptiveUpdate,
      isAdaptiveUpdate,
      streakVal,
      isAdaptiveUpdate,
      adaptiveIvVal,
      inc
    )
    .run();

  return { renamedFrom, username: finalUsername, aliases };
}

export async function recordAccountFailure(
  db,
  accountKeyOrUsername,
  {
    errorCode = 'POLL_ERROR',
    errorMessage = '',
    is404 = false,
    isPermanentBlock = false,
    blockedStatus = null,
  } = {}
) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const ts = nowIso();
  const existing = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind(key).first();

  const prevStatus = existing?.status || 'active';
  const prevErrors = Number(existing?.consecutive_errors) || 0;
  const prev404 = Number(existing?.consecutive_404) || 0;

  const consecutiveErrors = prevErrors + 1;
  const consecutive404 = is404 ? prev404 + 1 : prev404;

  const resolvedBlockStatus =
    blockedStatus === 'protected' || blockedStatus === 'suspended'
      ? blockedStatus
      : isPermanentBlock
        ? errorCode === 'FX_403_PROTECTED'
          ? 'protected'
          : 'suspended'
        : null;

  let status =
    prevStatus === 'paused' || prevStatus === 'protected' || prevStatus === 'suspended'
      ? prevStatus
      : 'active';
  if (status !== 'paused') {
    if (resolvedBlockStatus) {
      status = resolvedBlockStatus;
    } else if (status === 'active' && (consecutive404 >= 3 || consecutiveErrors >= 3)) {
      status = 'error';
    }
  }

  let nextPollAt = null;
  if (status === 'protected' || status === 'suspended') {
    const idx = Math.min(ERROR_BACKOFF_MINUTES.length - 1, Math.max(0, consecutiveErrors - 1));
    const mins = ERROR_BACKOFF_MINUTES[idx];
    nextPollAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
  } else if (status === 'error') {
    const idx = Math.min(ERROR_BACKOFF_MINUTES.length - 1, Math.max(0, consecutiveErrors - 3));
    const mins = ERROR_BACKOFF_MINUTES[idx];
    nextPollAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
  }

  const safeMsg = String(errorMessage || '').slice(0, 300);
  await db
    .prepare(
      `INSERT INTO accounts (
        account_key, username, status, is_monitored, last_checked_at,
        consecutive_errors, consecutive_404, next_poll_at, last_error_code, last_error, added_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_key) DO UPDATE SET
        status = excluded.status,
        last_checked_at = excluded.last_checked_at,
        consecutive_errors = excluded.consecutive_errors,
        consecutive_404 = excluded.consecutive_404,
        next_poll_at = excluded.next_poll_at,
        last_error_code = excluded.last_error_code,
        last_error = excluded.last_error`
    )
    .bind(
      key,
      cleanUsername(existing?.username || accountKeyOrUsername),
      status,
      ts,
      consecutiveErrors,
      consecutive404,
      nextPollAt,
      errorCode,
      safeMsg,
      ts
    )
    .run();

  const isBlockedStatus = status === 'suspended' || status === 'protected';
  const transitionedToBlocked =
    (isBlockedStatus && prevStatus !== status) ||
    (prevStatus !== 'suspended' && prevStatus !== 'protected' && is404 && consecutive404 === 3);

  return { transitionedToBlocked, status, consecutiveErrors, consecutive404, nextPollAt };
}

export async function getEffectiveSendAsDocument(db, env) {
  const val = await getSetting(db, 'send_as_document');
  if (val === 'true') return true;
  if (val === 'false') return false;
  return String(env?.SEND_AS_DOCUMENT || 'false').toLowerCase() === 'true';
}

export async function setSendAsDocument(db, enabled) {
  await setSetting(db, 'send_as_document', enabled ? 'true' : 'false');
}

export async function getEffectiveLanguage(db, env) {
  const fromDb = normalizeLanguage(await getSetting(db, 'language'));
  if (fromDb) return fromDb;
  return normalizeLanguage(env?.BOT_LANGUAGE) || 'en';
}

export async function setLanguage(db, lang) {
  const normalized = normalizeLanguage(lang);
  if (!normalized) return null;
  await setSetting(db, 'language', normalized);
  return normalized;
}

export async function getEffectiveTimezone(db, env, lang = 'en') {
  const saved = db ? await getSetting(db, 'timezone') : null;
  return resolveEffectiveTimezoneSpec(saved, env?.BOT_TIMEZONE, lang);
}

export async function setTimezone(db, rawSpec) {
  const parsed = parseTimezoneSpec(rawSpec);
  if (!parsed.valid) return { ok: false };
  await setSetting(db, 'timezone', parsed.spec);
  return { ok: true, ...parsed };
}

export async function listFailedMonitoredAccounts(db) {
  const res = await db
    .prepare(
      `SELECT * FROM accounts
       WHERE is_monitored = 1
         AND status IN ('active', 'error')
         AND (last_error_code IS NOT NULL OR consecutive_errors > 0)
       ORDER BY last_checked_at ASC`
    )
    .all();
  return (res?.results || []).map((r) => ({
    ...r,
    accountKey: r.account_key,
    username: r.username,
    xUserId: r.x_user_id || null,
    status: r.status || 'active',
    isMonitored: Boolean(r.is_monitored),
    lastTweetId: r.last_tweet_id || null,
    lastSuccessAt: r.last_success_at || null,
    consecutiveErrors: Number(r.consecutive_errors) || 0,
    consecutive404: Number(r.consecutive_404) || 0,
    lastErrorCode: r.last_error_code || null,
    lastError: r.last_error || null,
  }));
}

// --- Polling Schedule, Video Upload Config & Worker Public URL (v0.9.0) ---

export async function getGlobalPollIntervalSec(db, env) {
  if (db) {
    const raw = await getSetting(db, 'global_poll_interval_sec');
    if (raw !== null && raw !== undefined && raw !== '') {
      return clampPollIntervalSec(raw, DEFAULT_POLL_INTERVAL_SEC);
    }
  }
  return clampPollIntervalSec(env?.GLOBAL_POLL_INTERVAL_SEC, DEFAULT_POLL_INTERVAL_SEC);
}

export async function setGlobalPollIntervalSec(db, seconds) {
  const clamped = clampPollIntervalSec(seconds, DEFAULT_POLL_INTERVAL_SEC);
  await setSetting(db, 'global_poll_interval_sec', String(clamped));
  return clamped;
}

export async function setAccountPollMode(
  db,
  accountKeyOrUsername,
  { mode = 'global', intervalSec = null, initialAdaptiveIntervalSec = null } = {}
) {
  const row = await resolveAccountRow(db, accountKeyOrUsername);
  if (!row) return { updated: false };
  const cleanMode = mode === 'fixed' ? 'fixed' : mode === 'adaptive' ? 'adaptive' : 'global';
  const cleanInterval =
    cleanMode === 'fixed' ? clampPollIntervalSec(intervalSec, DEFAULT_POLL_INTERVAL_SEC) : null;
  const cleanAdaptiveIv =
    cleanMode === 'adaptive' ? clampPollIntervalSec(initialAdaptiveIntervalSec, DEFAULT_POLL_INTERVAL_SEC) : null;
  await db
    .prepare(
      `UPDATE accounts
       SET poll_mode = ?, poll_interval_sec = ?,
           empty_polls_streak = 0, adaptive_interval_sec = ?,
           next_scheduled_poll_at = NULL
       WHERE account_key = ?`
    )
    .bind(cleanMode, cleanInterval, cleanAdaptiveIv, row.accountKey)
    .run();
  return {
    updated: true,
    accountKey: row.accountKey,
    username: row.username,
    pollMode: cleanMode,
    pollIntervalSec: cleanInterval,
    adaptiveIntervalSec: cleanAdaptiveIv,
    emptyPollsStreak: 0,
  };
}

export async function setAllNonFixedPollMode(
  db,
  mode,
  { globalIntervalSec = DEFAULT_POLL_INTERVAL_SEC, initialAdaptiveIntervalSec = DEFAULT_POLL_INTERVAL_SEC, nowMs = Date.now() } = {}
) {
  const cleanMode = mode === 'adaptive' ? 'adaptive' : 'global';
  const res = await db
    .prepare(
      `SELECT account_key, poll_mode
       FROM accounts
       WHERE is_monitored = 1
       ORDER BY added_at ASC, account_key ASC`
    )
    .all();
  const rows = res?.results || [];
  const targetKeys = rows.filter((r) => r.poll_mode !== 'fixed').map((r) => r.account_key);
  const fixedCount = rows.filter((r) => r.poll_mode === 'fixed').length;
  const baseIv =
    cleanMode === 'adaptive'
      ? clampPollIntervalSec(initialAdaptiveIntervalSec, DEFAULT_POLL_INTERVAL_SEC)
      : clampPollIntervalSec(globalIntervalSec, DEFAULT_POLL_INTERVAL_SEC);

  const staggered = computeStaggeredSchedule(targetKeys, baseIv, nowMs);
  if (staggered.length) {
    const stmts = staggered.map((item) =>
      db
        .prepare(
          `UPDATE accounts
           SET poll_mode = ?,
               poll_interval_sec = NULL,
               empty_polls_streak = 0,
               adaptive_interval_sec = ?,
               next_scheduled_poll_at = ?
           WHERE account_key = ? AND poll_mode != 'fixed'`
        )
        .bind(cleanMode, cleanMode === 'adaptive' ? baseIv : null, item.nextScheduledPollAt, item.accountKey)
    );
    await runBatchChunked(db, stmts);
  }
  return {
    mode: cleanMode,
    updatedCount: targetKeys.length,
    fixedCount,
    intervalSec: baseIv,
  };
}

export async function applyGlobalPollInterval(db, intervalSec, nowMs = Date.now()) {
  const clamped = await setGlobalPollIntervalSec(db, intervalSec);
  const res = await db
    .prepare(
      `SELECT account_key, poll_mode
       FROM accounts
       WHERE is_monitored = 1
       ORDER BY added_at ASC, account_key ASC`
    )
    .all();
  const rows = res?.results || [];
  const globalKeys = rows
    .filter((r) => r.poll_mode !== 'fixed' && r.poll_mode !== 'adaptive')
    .map((r) => r.account_key);
  const fixedCount = rows.filter((r) => r.poll_mode === 'fixed').length;
  const adaptiveCount = rows.filter((r) => r.poll_mode === 'adaptive').length;

  const staggered = computeStaggeredSchedule(globalKeys, clamped, nowMs);
  if (staggered.length) {
    const stmts = staggered.map((item) =>
      db
        .prepare(
          `UPDATE accounts
           SET next_scheduled_poll_at = ?
           WHERE account_key = ? AND poll_mode = 'global'`
        )
        .bind(item.nextScheduledPollAt, item.accountKey)
    );
    await runBatchChunked(db, stmts);
  }
  return { intervalSec: clamped, globalCount: globalKeys.length, fixedCount, adaptiveCount, staggered };
}

export async function listMonitoredAccountsForPolling(db, env) {
  await seedAccountsIfNeeded(db, env);
  const res = await db
    .prepare(
      `SELECT account_key, username, status, is_monitored, poll_mode, poll_interval_sec,
              next_scheduled_poll_at, last_checked_at, last_new_tweet_at,
              empty_polls_streak, adaptive_interval_sec, sent_count
       FROM accounts
       WHERE is_monitored = 1
       ORDER BY added_at ASC, account_key ASC`
    )
    .all();
  return (res?.results || []).map((r) => ({
    accountKey: normUser(r.account_key),
    username: r.username,
    status: r.status || 'active',
    isMonitored: Number(r.is_monitored) === 1,
    pollMode: r.poll_mode === 'fixed' ? 'fixed' : r.poll_mode === 'adaptive' ? 'adaptive' : 'global',
    pollIntervalSec:
      r.poll_interval_sec !== null && r.poll_interval_sec !== undefined ? Number(r.poll_interval_sec) || null : null,
    nextScheduledPollAt: r.next_scheduled_poll_at || null,
    lastCheckedAt: r.last_checked_at || null,
    lastNewTweetAt: r.last_new_tweet_at || null,
    emptyPollsStreak: Number(r.empty_polls_streak) || 0,
    adaptiveIntervalSec:
      r.adaptive_interval_sec !== null && r.adaptive_interval_sec !== undefined
        ? Number(r.adaptive_interval_sec) || null
        : null,
    sentCount: Number(r.sent_count) || 0,
  }));
}

// --- Daily Account Analytics (v1.0.0) ---

export async function recordAccountDailyStat(
  db,
  accountKeyOrUsername,
  { newTweets = 0, mediaDelivered = 0, isEmpty = false, isError = false, nowMs = Date.now() } = {}
) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  if (!key) return;
  const dayUtc = utcDayString(nowMs);
  const emptyInc = isEmpty && !isError ? 1 : 0;
  const errInc = isError ? 1 : 0;
  const tweetsInc = Math.max(0, Math.floor(Number(newTweets) || 0));
  const mediaInc = Math.max(0, Math.floor(Number(mediaDelivered) || 0));

  await db
    .prepare(
      `INSERT INTO account_daily_stats (
        account_key, day_utc, polls_count, empty_polls, new_tweets, media_delivered, errors_count
      ) VALUES (?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(account_key, day_utc) DO UPDATE SET
        polls_count = account_daily_stats.polls_count + 1,
        empty_polls = account_daily_stats.empty_polls + excluded.empty_polls,
        new_tweets = account_daily_stats.new_tweets + excluded.new_tweets,
        media_delivered = account_daily_stats.media_delivered + excluded.media_delivered,
        errors_count = account_daily_stats.errors_count + excluded.errors_count`
    )
    .bind(key, dayUtc, emptyInc, tweetsInc, mediaInc, errInc)
    .run();
}

export async function getAccountTweets7d(db, accountKeyOrUsername, nowMs = Date.now()) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  if (!key) return 0;
  const cutoff = utcDayCutoff(7, nowMs);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(new_tweets), 0) AS tweets_7d
       FROM account_daily_stats
       WHERE account_key = ? AND day_utc >= ?`
    )
    .bind(key, cutoff)
    .first();
  return Number(row?.tweets_7d || 0);
}

function finalizeDailyStatTotals(row) {
  const pollsCount = Number(row?.polls_count || 0);
  const emptyPolls = Number(row?.empty_polls || 0);
  const errorsCount = Number(row?.errors_count || 0);
  const newTweets = Number(row?.new_tweets || 0);
  const mediaDelivered = Number(row?.media_delivered || 0);
  const okPolls = Math.max(0, pollsCount - errorsCount);
  const hitPolls = Math.max(0, pollsCount - emptyPolls - errorsCount);
  const hitRatePct = okPolls > 0 ? Number(((hitPolls / okPolls) * 100).toFixed(1)) : null;
  return {
    pollsCount,
    emptyPolls,
    errorsCount,
    hitPolls,
    okPolls,
    hitRatePct,
    newTweets,
    mediaDelivered,
  };
}

export async function getAccountDailyStats(db, accountKeyOrUsername, days = 7, nowMs = Date.now()) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const safeDays = Math.max(1, Math.min(35, Math.floor(Number(days) || 7)));
  const cutoff = utcDayCutoff(safeDays, nowMs);
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(polls_count), 0) AS polls_count,
         COALESCE(SUM(empty_polls), 0) AS empty_polls,
         COALESCE(SUM(new_tweets), 0) AS new_tweets,
         COALESCE(SUM(media_delivered), 0) AS media_delivered,
         COALESCE(SUM(errors_count), 0) AS errors_count
       FROM account_daily_stats
       WHERE account_key = ? AND day_utc >= ?`
    )
    .bind(key, cutoff)
    .first();
  return { days: safeDays, cutoffDayUtc: cutoff, ...finalizeDailyStatTotals(row) };
}

export async function getAccountDailyStatsSummary(db, days = 7, nowMs = Date.now()) {
  const safeDays = Math.max(1, Math.min(35, Math.floor(Number(days) || 7)));
  const cutoff = utcDayCutoff(safeDays, nowMs);
  const res = await db
    .prepare(
      `SELECT
         s.account_key,
         COALESCE(a.username, s.account_key) AS username,
         COALESCE(SUM(s.polls_count), 0) AS polls_count,
         COALESCE(SUM(s.empty_polls), 0) AS empty_polls,
         COALESCE(SUM(s.new_tweets), 0) AS new_tweets,
         COALESCE(SUM(s.media_delivered), 0) AS media_delivered,
         COALESCE(SUM(s.errors_count), 0) AS errors_count
       FROM account_daily_stats s
       LEFT JOIN accounts a ON a.account_key = s.account_key
       WHERE s.day_utc >= ?
       GROUP BY s.account_key`
    )
    .bind(cutoff)
    .all();

  const perAccount = (res?.results || []).map((r) => ({
    accountKey: normUser(r.account_key),
    username: r.username,
    ...finalizeDailyStatTotals(r),
  }));

  const agg = perAccount.reduce(
    (acc, item) => ({
      polls_count: acc.polls_count + item.pollsCount,
      empty_polls: acc.empty_polls + item.emptyPolls,
      new_tweets: acc.new_tweets + item.newTweets,
      media_delivered: acc.media_delivered + item.mediaDelivered,
      errors_count: acc.errors_count + item.errorsCount,
    }),
    { polls_count: 0, empty_polls: 0, new_tweets: 0, media_delivered: 0, errors_count: 0 }
  );

  const topActive = [...perAccount]
    .sort((a, b) => b.newTweets - a.newTweets || b.mediaDelivered - a.mediaDelivered || a.username.localeCompare(b.username))
    .slice(0, 5);
  const quietest = [...perAccount]
    .filter((a) => a.okPolls > 0)
    .sort((a, b) => a.newTweets - b.newTweets || b.emptyPolls - a.emptyPolls || a.username.localeCompare(b.username))
    .slice(0, 3);

  return {
    days: safeDays,
    cutoffDayUtc: cutoff,
    totals: finalizeDailyStatTotals(agg),
    accounts: perAccount,
    topActive,
    quietest,
  };
}

export async function getPollRunStats(db, hours = 24) {
  const cutoffIso = new Date(Date.now() - Math.max(1, Number(hours) || 24) * 3600 * 1000).toISOString();
  const row = await db
    .prepare(
      `SELECT
         COUNT(*) AS runs_count,
         COALESCE(SUM(accounts_total), 0) AS total_accounts_polled,
         COALESCE(SUM(fetched), 0) AS total_fetched,
         COALESCE(SUM(delivered), 0) AS total_delivered,
         COALESCE(SUM(failed), 0) AS total_failed,
         COALESCE(SUM(deferred), 0) AS total_deferred,
         COALESCE(SUM(subrequests_used), 0) AS total_subrequests,
         COALESCE(AVG(subrequests_used), 0) AS avg_subrequests,
         COALESCE(AVG(duration_ms), 0) AS avg_duration_ms
       FROM poll_runs
       WHERE started_at >= ?`
    )
    .bind(cutoffIso)
    .first();
  const runsCount = Number(row?.runs_count || 0);
  const totalAccountsPolled = Number(row?.total_accounts_polled || 0);
  const totalSubrequests = Number(row?.total_subrequests || 0);
  return {
    hours: Math.max(1, Number(hours) || 24),
    runsCount,
    totalAccountsPolled,
    totalFetched: Number(row?.total_fetched || 0),
    totalDelivered: Number(row?.total_delivered || 0),
    totalFailed: Number(row?.total_failed || 0),
    totalDeferred: Number(row?.total_deferred || 0),
    totalSubrequests,
    avgSubrequests: Number(Number(row?.avg_subrequests || 0).toFixed(2)),
    avgDurationMs: Math.round(Number(row?.avg_duration_ms || 0)),
    avgSubreqPerAccount:
      runsCount >= 10 && totalAccountsPolled > 0
        ? Math.max(1, Number((totalSubrequests / totalAccountsPolled).toFixed(2)))
        : 2.0,
  };
}

export function normalizeVideoUploadMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'best' || val === 'eco' || val === 'off') return val;
  return null;
}

export async function getEffectiveVideoConfig(db, env) {
  const dbMode = db ? normalizeVideoUploadMode(await getSetting(db, 'video_upload_mode')) : null;
  const envMode = normalizeVideoUploadMode(env?.VIDEO_UPLOAD_MODE);
  const mode = dbMode || envMode || 'best';

  const dbMaxRaw = db ? await getSetting(db, 'video_max_upload_mb') : null;
  const maxRaw = dbMaxRaw !== null && dbMaxRaw !== undefined && dbMaxRaw !== '' ? Number(dbMaxRaw) : Number(env?.MAX_VIDEO_UPLOAD_MB);
  const maxUploadMb = Number.isFinite(maxRaw) && maxRaw >= 20 ? Math.min(45, Math.floor(maxRaw)) : 40;

  const perRunRaw = Number(env?.MAX_LARGE_VIDEO_UPLOADS_PER_RUN);
  const maxLargeUploadsPerRun =
    Number.isFinite(perRunRaw) && perRunRaw >= 1 ? Math.min(2, Math.floor(perRunRaw)) : 1;

  return { mode, maxUploadMb, maxLargeUploadsPerRun };
}

export async function setVideoUploadMode(db, mode) {
  const normalized = normalizeVideoUploadMode(mode);
  if (!normalized) return null;
  await setSetting(db, 'video_upload_mode', normalized);
  return normalized;
}

export async function setVideoMaxUploadMb(db, mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n < 20 || n > 45) return null;
  const clean = Math.floor(n);
  await setSetting(db, 'video_max_upload_mb', String(clean));
  return clean;
}

export async function getEffectiveWorkerPublicUrl(db, env) {
  const fromEnv = String(env?.WORKER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv;
  if (db) {
    const fromDb = String((await getSetting(db, 'worker_public_url')) || '').trim().replace(/\/+$/, '');
    if (fromDb && /^https?:\/\//i.test(fromDb)) return fromDb;
  }
  return '';
}

export async function setWorkerPublicUrl(db, origin) {
  const clean = String(origin || '').trim().replace(/\/+$/, '');
  if (!clean || !/^https?:\/\//i.test(clean)) return null;
  await setSetting(db, 'worker_public_url', clean);
  return clean;
}

export async function getEffectiveSensitiveMode(db, env, accountRowOrKey = null) {
  if (accountRowOrKey) {
    let rowMode = null;
    if (typeof accountRowOrKey === 'object') {
      rowMode = normalizeSensitiveMode(accountRowOrKey.sensitiveMode ?? accountRowOrKey.sensitive_mode);
    } else if (db) {
      const row = await resolveAccountRow(db, accountRowOrKey);
      rowMode = row?.sensitiveMode || null;
    }
    if (rowMode) return rowMode;
  }
  if (db) {
    const fromDb = normalizeSensitiveMode(await getSetting(db, 'sensitive_mode'));
    if (fromDb) return fromDb;
  }
  return normalizeSensitiveMode(env?.SENSITIVE_MODE) || 'off';
}

export async function setGlobalSensitiveMode(db, mode) {
  const normalized = normalizeSensitiveMode(mode);
  if (!normalized) return null;
  await setSetting(db, 'sensitive_mode', normalized);
  return normalized;
}

export async function setAccountSensitiveMode(db, accountKeyOrUsername, modeOrNull) {
  const row = await resolveAccountRow(db, accountKeyOrUsername);
  if (!row) return { updated: false };
  const val = modeOrNull === null || modeOrNull === 'inherit' ? null : normalizeSensitiveMode(modeOrNull);
  if (modeOrNull !== null && modeOrNull !== 'inherit' && !val) {
    return { updated: false, invalid: true };
  }
  await db
    .prepare('UPDATE accounts SET sensitive_mode = ? WHERE account_key = ?')
    .bind(val, row.accountKey)
    .run();
  return { updated: true, accountKey: row.accountKey, username: row.username, sensitiveMode: val };
}

export async function listAccountSensitiveOverrides(db) {
  const res = await db
    .prepare("SELECT account_key, username, sensitive_mode FROM accounts WHERE is_monitored = 1 AND sensitive_mode IS NOT NULL ORDER BY account_key ASC")
    .all();
  return (res?.results || []).map((r) => ({
    accountKey: normUser(r.account_key),
    username: r.username,
    sensitiveMode: normalizeSensitiveMode(r.sensitive_mode),
  }));
}

export function normalizeContentTypeList(rawOrArray) {
  const validSet = new Set(VALID_CONTENT_TYPES);
  const items = Array.isArray(rawOrArray)
    ? rawOrArray
    : rawOrArray instanceof Set
      ? [...rawOrArray]
      : String(rawOrArray || '').split(',');
  const chosen = new Set();
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (validSet.has(clean)) chosen.add(clean);
  }
  return VALID_CONTENT_TYPES.filter((t) => chosen.has(t));
}

export async function getDefaultMediaTypes(db, env) {
  if (db) {
    const fromDb = await getSetting(db, 'default_media_types');
    if (fromDb) return parseContentTypes(fromDb, DEFAULT_CONTENT_TYPES);
  }
  return parseContentTypes(env?.MEDIA_TYPES, DEFAULT_CONTENT_TYPES);
}

export async function setDefaultMediaTypes(db, rawOrArray) {
  const normalized = normalizeContentTypeList(rawOrArray);
  if (!normalized.length) return { updated: false, reason: 'empty' };
  const csv = normalized.join(',');
  await setSetting(db, 'default_media_types', csv);
  return { updated: true, types: normalized, csv };
}

export async function setChatAllowedMediaTypes(db, env, rawChatId, typesOrNull) {
  const chat = await getRecipientChat(db, env, rawChatId);
  if (!chat) return { updated: false, reason: 'chat_not_found' };
  if (typesOrNull === null || typesOrNull === undefined || String(typesOrNull).trim().toLowerCase() === 'inherit') {
    await db
      .prepare('UPDATE recipient_chats SET allowed_media_types = NULL WHERE chat_id = ?')
      .bind(chat.chatId)
      .run();
    return { updated: true, chatId: chat.chatId, allowedMediaTypes: null };
  }
  const normalized = normalizeContentTypeList(typesOrNull);
  if (!normalized.length) {
    return { updated: false, reason: 'empty' };
  }
  const csv = normalized.join(',');
  await db
    .prepare('UPDATE recipient_chats SET allowed_media_types = ? WHERE chat_id = ?')
    .bind(csv, chat.chatId)
    .run();
  return { updated: true, chatId: chat.chatId, allowedMediaTypes: csv, types: normalized };
}

export function resolveChatMediaTypes(chatRow, accountRow, globalDefaultTypes = new Set(DEFAULT_CONTENT_TYPES)) {
  const baseGlobal =
    globalDefaultTypes instanceof Set && globalDefaultTypes.size
      ? globalDefaultTypes
      : parseContentTypes(globalDefaultTypes, DEFAULT_CONTENT_TYPES);
  if (chatRow?.allowedMediaTypes) {
    return parseContentTypes(chatRow.allowedMediaTypes, [...baseGlobal]);
  }
  if (chatRow?.allowed_media_types) {
    return parseContentTypes(chatRow.allowed_media_types, [...baseGlobal]);
  }
  const accOverride = accountRow?.mediaTypesOverride ?? accountRow?.media_types_override;
  if (accOverride) {
    return parseContentTypes(accOverride, [...baseGlobal]);
  }
  return new Set(baseGlobal);
}

export async function updateAccountFilters(db, accountKeyOrUsername, patch = {}) {
  const row = await resolveAccountRow(db, accountKeyOrUsername);
  if (!row) return { updated: false };
  if (patch.reset) {
    await db
      .prepare(
        `UPDATE accounts
         SET media_types_override = NULL, include_reposts = NULL, include_replies = NULL, include_quotes = NULL,
             keyword_allow_json = NULL, keyword_block_json = NULL
         WHERE account_key = ?`
      )
      .bind(row.accountKey)
      .run();
    return { updated: true, account: await resolveAccountRow(db, row.accountKey) };
  }

  const nextMedia = patch.mediaTypesOverride === undefined ? row.media_types_override : patch.mediaTypesOverride;
  const nextReposts =
    patch.includeReposts === undefined
      ? row.include_reposts
      : patch.includeReposts === null
        ? null
        : patch.includeReposts
          ? 1
          : 0;
  const nextReplies =
    patch.includeReplies === undefined
      ? row.include_replies
      : patch.includeReplies === null
        ? null
        : patch.includeReplies
          ? 1
          : 0;
  const nextQuotes =
    patch.includeQuotes === undefined
      ? row.include_quotes
      : patch.includeQuotes === null
        ? null
        : patch.includeQuotes
          ? 1
          : 0;
  const nextAllow =
    patch.keywordAllow === undefined
      ? row.keyword_allow_json
      : patch.keywordAllow === null
        ? null
        : JSON.stringify(parseKeywordList(patch.keywordAllow));
  const nextBlock =
    patch.keywordBlock === undefined
      ? row.keyword_block_json
      : patch.keywordBlock === null
        ? null
        : JSON.stringify(parseKeywordList(patch.keywordBlock));

  await db
    .prepare(
      `UPDATE accounts
       SET media_types_override = ?, include_reposts = ?, include_replies = ?, include_quotes = ?,
           keyword_allow_json = ?, keyword_block_json = ?
       WHERE account_key = ?`
    )
    .bind(nextMedia, nextReposts, nextReplies, nextQuotes, nextAllow, nextBlock, row.accountKey)
    .run();

  return { updated: true, account: await resolveAccountRow(db, row.accountKey) };
}

export async function getEffectiveRecipients(db, env) {
  const seeded = await getSetting(db, 'recipients_seeded');
  if (seeded !== 'true') {
    return parseChatIds(env?.TELEGRAM_CHAT_ID);
  }
  const res = await db
    .prepare("SELECT chat_id FROM recipient_chats WHERE status = 'active' ORDER BY added_at ASC, chat_id ASC")
    .all();
  return (res?.results || []).map((r) => r.chat_id);
}

export async function listRecipientChats(db, env, { includeDisabled = false } = {}) {
  await seedRecipientsIfNeeded(db, env);
  const sql = includeDisabled
    ? 'SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats ORDER BY added_at ASC, chat_id ASC'
    : "SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats WHERE status = 'active' ORDER BY added_at ASC, chat_id ASC";
  const res = await db.prepare(sql).all();
  return (res?.results || []).map((r) => {
    const parsed = parseRecipientTarget(r.chat_id);
    const threadId = r.thread_id !== null && r.thread_id !== undefined ? Number(r.thread_id) : parsed.threadId;
    return {
      chatId: String(r.chat_id),
      rawChatId: parsed.chatId,
      threadId: threadId && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
      topicTitle: r.topic_title || null,
      title: r.title || null,
      chatType: r.chat_type || null,
      status: r.status || 'active',
      allowedAccounts: parseAllowedAccounts(r.allowed_accounts_json),
      allowedMediaTypes: r.allowed_media_types ? String(r.allowed_media_types) : null,
      addedAt: r.added_at || null,
    };
  });
}

export async function getRecipientChat(db, env, rawChatId) {
  await seedRecipientsIfNeeded(db, env);
  const clean = String(rawChatId || '').trim();
  if (!clean) return null;
  const r = await db
    .prepare(
      'SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats WHERE chat_id = ? LIMIT 1'
    )
    .bind(clean)
    .first();
  if (!r) return null;
  const parsed = parseRecipientTarget(r.chat_id);
  const threadId = r.thread_id !== null && r.thread_id !== undefined ? Number(r.thread_id) : parsed.threadId;
  return {
    chatId: String(r.chat_id),
    rawChatId: parsed.chatId,
    threadId: threadId && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
    topicTitle: r.topic_title || null,
    title: r.title || null,
    chatType: r.chat_type || null,
    status: r.status || 'active',
    allowedAccounts: parseAllowedAccounts(r.allowed_accounts_json),
    allowedMediaTypes: r.allowed_media_types ? String(r.allowed_media_types) : null,
    addedAt: r.added_at || null,
  };
}

export async function updateRecipientChatMeta(
  db,
  rawChatId,
  { title = undefined, chatType = undefined, status = undefined, topicTitle = undefined } = {}
) {
  const clean = String(rawChatId || '').trim();
  const existing = await db
    .prepare('SELECT chat_id, title, chat_type, status, topic_title FROM recipient_chats WHERE chat_id = ? LIMIT 1')
    .bind(clean)
    .first();
  if (!existing) return { updated: false };

  const nextTitle = title === undefined ? existing.title : title || null;
  const nextChatType = chatType === undefined ? existing.chat_type : chatType || null;
  const nextStatus = status === undefined ? existing.status : status || 'active';
  const nextTopicTitle = topicTitle === undefined ? existing.topic_title : topicTitle || null;

  await db
    .prepare('UPDATE recipient_chats SET title = ?, chat_type = ?, status = ?, topic_title = ? WHERE chat_id = ?')
    .bind(nextTitle, nextChatType, nextStatus, nextTopicTitle, clean)
    .run();

  return { updated: true, chatId: clean, title: nextTitle, chatType: nextChatType, status: nextStatus, topicTitle: nextTopicTitle };
}

export async function setChatAllowedAccounts(db, env, rawChatId, allowedAccountKeysOrNull) {
  await seedRecipientsIfNeeded(db, env);
  const clean = String(rawChatId || '').trim();
  const existing = await db
    .prepare('SELECT chat_id FROM recipient_chats WHERE chat_id = ? LIMIT 1')
    .bind(clean)
    .first();
  if (!existing) return { updated: false, reason: 'not_found' };

  if (allowedAccountKeysOrNull === null) {
    await db
      .prepare('UPDATE recipient_chats SET allowed_accounts_json = NULL WHERE chat_id = ?')
      .bind(clean)
      .run();
    return { updated: true, chatId: clean, mode: 'all', allowedAccounts: null };
  }

  const normalized = parseAllowedAccounts(Array.isArray(allowedAccountKeysOrNull) ? allowedAccountKeysOrNull : []) || [];
  await db
    .prepare('UPDATE recipient_chats SET allowed_accounts_json = ? WHERE chat_id = ?')
    .bind(JSON.stringify(normalized), clean)
    .run();
  return {
    updated: true,
    chatId: clean,
    mode: normalized.length ? 'custom' : 'none',
    allowedAccounts: normalized,
  };
}

export async function toggleChatAllowedAccount(db, env, rawChatId, accountKeyOrUsername) {
  await seedRecipientsIfNeeded(db, env);
  await seedAccountsIfNeeded(db, env);
  const chat = await getRecipientChat(db, env, rawChatId);
  if (!chat) return { updated: false, reason: 'chat_not_found' };

  const monitored = await listMonitoredAccountsWithMeta(db, env);
  const monitoredKeys = monitored.map((a) => a.accountKey);
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  if (!key || !monitoredKeys.includes(key)) {
    return { updated: false, reason: 'account_not_found' };
  }

  if (chat.allowedAccounts === null) {
    // Smart Toggle: unchecking one account from All expands into all monitored accounts minus that one.
    const next = monitoredKeys.filter((k) => k !== key);
    await setChatAllowedAccounts(db, env, chat.chatId, next);
    return {
      updated: true,
      chatId: chat.chatId,
      accountKey: key,
      enabled: false,
      mode: next.length ? 'custom' : 'none',
      allowedAccounts: next,
    };
  }

  const set = new Set(chat.allowedAccounts);
  let enabled;
  if (set.has(key)) {
    set.delete(key);
    enabled = false;
  } else {
    set.add(key);
    enabled = true;
  }
  const next = Array.from(set);
  // Keep explicit custom array even when all current accounts are checked so newly /add'd accounts don't auto-leak.
  await setChatAllowedAccounts(db, env, chat.chatId, next);
  return {
    updated: true,
    chatId: chat.chatId,
    accountKey: key,
    enabled,
    mode: next.length ? 'custom' : 'none',
    allowedAccounts: next,
  };
}

export async function getRecipientsForAccount(db, env, accountKeyOrUsername) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const chats = await listRecipientChats(db, env, { includeDisabled: false });
  return chats
    .filter((c) => c.allowedAccounts === null || (key && c.allowedAccounts.includes(key)))
    .map((c) => c.chatId);
}

export async function getRecipientCountsByAccount(db, env) {
  const monitored = await listMonitoredAccountsWithMeta(db, env);
  const activeChats = await listRecipientChats(db, env, { includeDisabled: false });
  const byAccount = {};
  for (const acc of monitored) {
    byAccount[acc.accountKey] = activeChats.filter(
      (c) => c.allowedAccounts === null || c.allowedAccounts.includes(acc.accountKey)
    );
  }
  return { totalActiveChats: activeChats.length, byAccount };
}

export async function addRecipientChat(db, env, rawChatId, maxRecipients = 10, meta = {}) {
  const parsed = parseRecipientTarget(rawChatId);
  if (!parsed.valid) {
    return { added: false, reason: 'invalid', chatId: String(rawChatId || '').trim(), chats: await getEffectiveRecipients(db, env) };
  }
  const threadId = meta.threadId ? Number(meta.threadId) : parsed.threadId;
  const targetKey = formatRecipientTarget(parsed.chatId, threadId);

  await seedRecipientsIfNeeded(db, env);
  const current = await getEffectiveRecipients(db, env);
  if (current.includes(targetKey)) {
    return { added: false, reason: 'exists', chatId: targetKey, chats: current };
  }
  if (current.length >= maxRecipients) {
    return { added: false, reason: 'limit', chatId: targetKey, chats: current };
  }
  await db
    .prepare(
      `INSERT INTO recipient_chats (chat_id, title, chat_type, status, added_at, thread_id, topic_title)
       VALUES (?, ?, ?, 'active', ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         title = COALESCE(excluded.title, recipient_chats.title),
         chat_type = COALESCE(excluded.chat_type, recipient_chats.chat_type),
         thread_id = COALESCE(excluded.thread_id, recipient_chats.thread_id),
         topic_title = COALESCE(excluded.topic_title, recipient_chats.topic_title),
         status = 'active'`
    )
    .bind(targetKey, meta.title || null, meta.chatType || null, nowIso(), threadId || null, meta.topicTitle || null)
    .run();
  return { added: true, chatId: targetKey, chats: await getEffectiveRecipients(db, env) };
}

export async function removeRecipientChat(db, env, rawChatId) {
  const clean = String(rawChatId || '').trim();
  await seedRecipientsIfNeeded(db, env);
  const result = await db.prepare('DELETE FROM recipient_chats WHERE chat_id = ?').bind(clean).run();
  const removed = Number(result?.meta?.changes || 0) > 0;
  return { removed, chatId: clean, chats: await getEffectiveRecipients(db, env) };
}

export async function disableRecipientChat(db, chatId) {
  await db
    .prepare("UPDATE recipient_chats SET status = 'disabled' WHERE chat_id = ?")
    .bind(String(chatId))
    .run();
}

export async function hasAccount(db, accountKeyOrUsername) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const row = await db
    .prepare('SELECT last_checked_at, last_tweet_id FROM accounts WHERE account_key = ?')
    .bind(key)
    .first();
  if (!row) return false;
  return Boolean(row.last_checked_at || row.last_tweet_id);
}

export async function getLastTweetId(db, accountKeyOrUsername) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const row = await db
    .prepare('SELECT last_tweet_id FROM accounts WHERE account_key = ?')
    .bind(key)
    .first();
  return row?.last_tweet_id ? String(row.last_tweet_id) : null;
}

export async function listAccountsMap(db) {
  const res = await db.prepare('SELECT * FROM accounts ORDER BY added_at ASC, account_key ASC').all();
  const map = {};
  for (const r of res?.results || []) {
    if (!r.last_checked_at && !r.last_tweet_id && Number(r.sent_count) === 0 && !r.last_error && r.status === 'active') {
      continue;
    }
    map[r.account_key] = {
      username: r.username,
      xUserId: r.x_user_id || null,
      aliases: parseJsonArray(r.aliases_json),
      status: r.status || 'active',
      isMonitored: Number(r.is_monitored) === 1,
      lastTweetId: r.last_tweet_id || null,
      lastCheckedAt: r.last_checked_at || null,
      lastSuccessAt: r.last_success_at || null,
      consecutiveErrors: Number(r.consecutive_errors) || 0,
      consecutive404: Number(r.consecutive_404) || 0,
      nextPollAt: r.next_poll_at || null,
      lastErrorCode: r.last_error_code || null,
      lastError: r.last_error || null,
      sentCount: Number(r.sent_count) || 0,
      sensitiveMode: normalizeSensitiveMode(r.sensitive_mode),
      mediaTypesOverride: r.media_types_override || null,
      includeReposts: r.include_reposts === null || r.include_reposts === undefined ? null : Number(r.include_reposts) === 1,
      includeReplies: r.include_replies === null || r.include_replies === undefined ? null : Number(r.include_replies) === 1,
      includeQuotes: r.include_quotes === null || r.include_quotes === undefined ? null : Number(r.include_quotes) === 1,
      keywordAllow: r.keyword_allow_json ? parseKeywordList(r.keyword_allow_json) : null,
      keywordBlock: r.keyword_block_json ? parseKeywordList(r.keyword_block_json) : null,
      pollMode: r.poll_mode === 'fixed' ? 'fixed' : r.poll_mode === 'adaptive' ? 'adaptive' : 'global',
      pollIntervalSec:
        r.poll_interval_sec !== null && r.poll_interval_sec !== undefined ? Number(r.poll_interval_sec) || null : null,
      nextScheduledPollAt: r.next_scheduled_poll_at || null,
      lastNewTweetAt: r.last_new_tweet_at || null,
      emptyPollsStreak: Number(r.empty_polls_streak) || 0,
      adaptiveIntervalSec:
        r.adaptive_interval_sec !== null && r.adaptive_interval_sec !== undefined
          ? Number(r.adaptive_interval_sec) || null
          : null,
    };
  }
  return map;
}

export async function getTrackedMediaCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM sent_media').first();
  return Number(row?.cnt || 0);
}

export async function getMediaStatus(db, tweetId, mediaId, chatId = null) {
  let row;
  if (chatId) {
    row = await db
      .prepare(
        `SELECT status FROM sent_media
         WHERE tweet_id = ? AND media_id = ? AND (chat_id = ? OR chat_id = '*')
         ORDER BY CASE WHEN chat_id = ? THEN 0 ELSE 1 END
         LIMIT 1`
      )
      .bind(String(tweetId), String(mediaId), String(chatId), String(chatId))
      .first();
  } else {
    row = await db
      .prepare('SELECT status FROM sent_media WHERE tweet_id = ? AND media_id = ? LIMIT 1')
      .bind(String(tweetId), String(mediaId))
      .first();
  }
  return row ? String(row.status) : null;
}

export async function isMediaSeen(db, tweetId, mediaId, chatId = null) {
  return (await getMediaStatus(db, tweetId, mediaId, chatId)) !== null;
}

export async function isTweetSeen(db, tweetId) {
  const row = await db
    .prepare('SELECT 1 AS hit FROM sent_media WHERE tweet_id = ? LIMIT 1')
    .bind(String(tweetId))
    .first();
  return Boolean(row);
}

export async function isMediaDelivered(db, tweetId, mediaId, chatId = null) {
  const status = await getMediaStatus(db, tweetId, mediaId, chatId);
  return status === 'sent' || status === 'link';
}

export async function getPendingMediaByChat(
  db,
  tweet,
  recipients,
  { mode = 'poll', includeBaseline = false, force = false, chatMediaTypesMap = null } = {}
) {
  const map = {};
  if (!recipients?.length || !tweet?.media?.length) return map;

  const getAllowedForChat = (cid) => {
    if (!chatMediaTypesMap) return null;
    const val = chatMediaTypesMap instanceof Map ? chatMediaTypesMap.get(cid) : chatMediaTypesMap[cid];
    return val instanceof Set ? val : null;
  };

  if (force && mode === 'backfill') {
    for (const cid of recipients) {
      const allowed = getAllowedForChat(cid);
      const filtered = allowed ? tweet.media.filter((m) => allowed.has(m.type)) : [...tweet.media];
      if (filtered.length) map[cid] = filtered;
    }
    return map;
  }

  const res = await db
    .prepare('SELECT media_id, chat_id, status FROM sent_media WHERE tweet_id = ?')
    .bind(String(tweet.tweetId))
    .all();

  const statusLookup = new Map();
  for (const r of res?.results || []) {
    statusLookup.set(`${r.media_id}|${r.chat_id}`, String(r.status));
  }

  for (const cid of recipients) {
    const allowed = getAllowedForChat(cid);
    const pending = [];
    for (const m of tweet.media) {
      if (allowed && !allowed.has(m.type)) continue;
      const exact = statusLookup.get(`${m.mediaId}|${cid}`);
      const wildcard = statusLookup.get(`${m.mediaId}|*`);
      if (mode === 'backfill' || includeBaseline) {
        const st = cid !== '*' ? exact || null : wildcard || null;
        if (st !== 'sent' && st !== 'link') pending.push(m);
      } else {
        const st = exact || wildcard || null;
        if (st === null) pending.push(m);
      }
    }
    if (pending.length) map[cid] = pending;
  }
  return map;
}

export async function markMedia(db, username, tweetId, mediaId, status = 'sent', chatId = '*') {
  await db
    .prepare(
      `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tweet_id, media_id, chat_id) DO UPDATE SET
         account_key = excluded.account_key,
         status = excluded.status,
         created_at = excluded.created_at`
    )
    .bind(String(tweetId), String(mediaId), String(chatId), normUser(username), status, nowIso())
    .run();
}

export async function markMediaBatch(db, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const ts = nowIso();
  const stmts = entries.map((e) =>
    db
      .prepare(
        `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(tweet_id, media_id, chat_id) DO UPDATE SET
           account_key = excluded.account_key,
           status = excluded.status,
           created_at = excluded.created_at`
      )
      .bind(
        String(e.tweetId),
        String(e.mediaId),
        String(e.chatId ?? '*'),
        normUser(e.username),
        String(e.status || 'sent'),
        ts
      )
  );
  await runBatchChunked(db, stmts, 50);
  return stmts.length;
}

export async function markBaseline(db, username, lastTweetId, mediaKeys) {
  const key = normUser(username);
  const ts = nowIso();
  const stmts = [
    db
      .prepare(
        `INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, last_success_at, last_error, last_error_code, sent_count, added_at)
         VALUES (?, ?, 1, ?, ?, ?, NULL, NULL, 0, ?)
         ON CONFLICT(account_key) DO UPDATE SET
           username = excluded.username,
           last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
           last_checked_at = excluded.last_checked_at,
           last_success_at = excluded.last_success_at,
           last_error = NULL,
           last_error_code = NULL`
      )
      .bind(key, username, lastTweetId ? String(lastTweetId) : null, ts, ts, ts),
  ];

  for (const [tweetId, mediaId] of mediaKeys) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
           VALUES (?, ?, '*', ?, 'baseline', ?)`
        )
        .bind(String(tweetId), String(mediaId), key, ts)
    );
  }
  await runBatchChunked(db, stmts);
}

export async function updateAccount(
  db,
  username,
  { lastTweetId, lastError = null, lastErrorCode = null, incrementSent = 0 } = {}
) {
  const key = normUser(username);
  const ts = nowIso();
  const inc = Math.max(0, Number(incrementSent) || 0);
  await db
    .prepare(
      `INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, last_error, last_error_code, sent_count, added_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_key) DO UPDATE SET
         username = excluded.username,
         last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
         last_checked_at = excluded.last_checked_at,
         last_error = excluded.last_error,
         last_error_code = excluded.last_error_code,
         sent_count = accounts.sent_count + ?`
    )
    .bind(
      key,
      username,
      lastTweetId !== undefined && lastTweetId !== null ? String(lastTweetId) : null,
      ts,
      lastError,
      lastErrorCode,
      inc,
      ts,
      inc
    )
    .run();
}

// --- Retry Queue & Dead-Letter Queue (DLQ) ---

export async function upsertRetryItem(
  db,
  { tweetId, accountKey, payload, errorCode = 'UNKNOWN', error = '', maxRetries = 5, retryAfterSeconds = null }
) {
  const tid = String(tweetId);
  const existing = await db.prepare('SELECT retry_count FROM retry_queue WHERE tweet_id = ?').bind(tid).first();
  const retryCount = (Number(existing?.retry_count) || 0) + 1;
  const safeErr = String(error || '').slice(0, 400);
  const ts = nowIso();

  if (retryCount >= maxRetries) {
    await db.batch([
      db.prepare('DELETE FROM retry_queue WHERE tweet_id = ?').bind(tid),
      db
        .prepare(
          `INSERT INTO dead_letter (tweet_id, account_key, payload_json, retry_count, last_error_code, last_error, failed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tweet_id) DO UPDATE SET
             retry_count = excluded.retry_count,
             last_error_code = excluded.last_error_code,
             last_error = excluded.last_error,
             failed_at = excluded.failed_at`
        )
        .bind(tid, normUser(accountKey), JSON.stringify(payload), retryCount, String(errorCode), safeErr, ts),
    ]);
    return { movedToDlq: true, retryCount, nextRetryAt: null };
  }

  const delayMs =
    retryAfterSeconds !== null && retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : RETRY_BACKOFF_MINUTES[Math.min(RETRY_BACKOFF_MINUTES.length - 1, retryCount - 1)] * 60 * 1000;
  const nextRetryAt = new Date(Date.now() + delayMs).toISOString();

  await db
    .prepare(
      `INSERT INTO retry_queue (tweet_id, account_key, payload_json, retry_count, next_retry_at, last_error_code, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tweet_id) DO UPDATE SET
         payload_json = excluded.payload_json,
         retry_count = excluded.retry_count,
         next_retry_at = excluded.next_retry_at,
         last_error_code = excluded.last_error_code,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`
    )
    .bind(tid, normUser(accountKey), JSON.stringify(payload), retryCount, nextRetryAt, String(errorCode), safeErr, ts)
    .run();

  return { movedToDlq: false, retryCount, nextRetryAt };
}

export async function getDueRetryItems(db, limit = 5) {
  const res = await db
    .prepare(
      `SELECT * FROM retry_queue
       WHERE next_retry_at IS NULL OR next_retry_at <= ?
       ORDER BY next_retry_at ASC, updated_at ASC
       LIMIT ?`
    )
    .bind(nowIso(), Math.max(1, limit))
    .all();
  return (res?.results || []).map((r) => ({
    tweetId: r.tweet_id,
    accountKey: r.account_key,
    payload: JSON.parse(r.payload_json || '{}'),
    retryCount: Number(r.retry_count) || 0,
    nextRetryAt: r.next_retry_at,
    lastErrorCode: r.last_error_code,
    lastError: r.last_error,
  }));
}

export async function deleteRetryItem(db, tweetId) {
  await db.prepare('DELETE FROM retry_queue WHERE tweet_id = ?').bind(String(tweetId)).run();
}

export async function getRetryQueueCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM retry_queue').first();
  return Number(row?.cnt || 0);
}

export async function listDeadLetter(db, limit = 20) {
  const res = await db
    .prepare('SELECT * FROM dead_letter ORDER BY failed_at DESC LIMIT ?')
    .bind(Math.max(1, Math.min(100, limit)))
    .all();
  return (res?.results || []).map((r) => ({
    tweetId: r.tweet_id,
    accountKey: r.account_key,
    retryCount: Number(r.retry_count) || 0,
    lastErrorCode: r.last_error_code,
    lastError: r.last_error,
    failedAt: r.failed_at,
  }));
}

export async function getDeadLetterCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM dead_letter').first();
  return Number(row?.cnt || 0);
}

export async function requeueDeadLetter(db, tweetIdOrAll) {
  const ts = nowIso();
  let rows = [];
  if (String(tweetIdOrAll).toLowerCase() === 'all') {
    const res = await db.prepare('SELECT * FROM dead_letter').all();
    rows = res?.results || [];
  } else {
    const row = await db
      .prepare('SELECT * FROM dead_letter WHERE tweet_id = ?')
      .bind(String(tweetIdOrAll).trim())
      .first();
    if (row) rows = [row];
  }
  if (!rows.length) return 0;

  const stmts = [];
  for (const r of rows) {
    let parsedPayload = null;
    try {
      parsedPayload = JSON.parse(r.payload_json || '{}');
    } catch {
      parsedPayload = null;
    }

    if (parsedPayload?.needsHydration === true) {
      const accKey = normUser(parsedPayload.accountKey || r.account_key);
      const username = cleanUsername(parsedPayload.username || parsedPayload.accountKey || r.account_key);
      const sourceProvider = String(parsedPayload.sourceProvider || 'rss');
      const discoveredAt = String(parsedPayload.discoveredAt || r.failed_at || ts);
      stmts.push(
        db
          .prepare(
            `INSERT INTO pending_tweets (
              tweet_id, account_key, username, source_provider,
              retry_count, next_retry_at, claimed_by, claimed_until,
              last_error_code, last_error, discovered_at, updated_at
            ) VALUES (?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?)
            ON CONFLICT(tweet_id) DO UPDATE SET
              account_key = excluded.account_key,
              username = excluded.username,
              source_provider = excluded.source_provider,
              retry_count = 0,
              next_retry_at = excluded.next_retry_at,
              claimed_by = NULL,
              claimed_until = NULL,
              last_error_code = excluded.last_error_code,
              last_error = excluded.last_error,
              discovered_at = COALESCE(pending_tweets.discovered_at, excluded.discovered_at),
              updated_at = excluded.updated_at`
          )
          .bind(
            r.tweet_id,
            accKey,
            username,
            sourceProvider,
            ts,
            r.last_error_code || null,
            r.last_error || null,
            discoveredAt,
            ts
          )
      );
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO retry_queue (tweet_id, account_key, payload_json, retry_count, next_retry_at, last_error_code, last_error, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, ?, ?)
             ON CONFLICT(tweet_id) DO UPDATE SET
               retry_count = 0, next_retry_at = excluded.next_retry_at, updated_at = excluded.updated_at`
          )
          .bind(r.tweet_id, r.account_key, r.payload_json, ts, r.last_error_code, r.last_error, ts)
      );
    }
    stmts.push(db.prepare('DELETE FROM dead_letter WHERE tweet_id = ?').bind(r.tweet_id));
  }
  await runBatchChunked(db, stmts);
  return rows.length;
}

// --- Pending Hydration Queue & Per-Provider Metrics (v1.1.0) ---

export async function enqueuePendingTweets(db, items = []) {
  if (!Array.isArray(items) || !items.length) return 0;
  const ts = nowIso();
  const stmts = [];
  for (const item of items) {
    const tid = String(item?.tweetId || '').trim();
    if (!tid) continue;
    const accKey = normUser(item.accountKey || item.username);
    const username = cleanUsername(item.username || accKey);
    const sourceProvider = String(item.sourceProvider || 'rss');
    const errCode = item.errorCode ? String(item.errorCode) : null;
    const errMsg = item.error ? String(item.error).slice(0, 400) : null;
    const discoveredAt = String(item.discoveredAt || ts);
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO pending_tweets (
            tweet_id, account_key, username, source_provider,
            retry_count, next_retry_at, claimed_by, claimed_until,
            last_error_code, last_error, discovered_at, updated_at
          ) VALUES (?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?)`
        )
        .bind(tid, accKey, username, sourceProvider, ts, errCode, errMsg, discoveredAt, ts)
    );
  }
  if (stmts.length) {
    await runBatchChunked(db, stmts);
  }
  return stmts.length;
}

export async function getDuePendingTweets(db, limit = 3) {
  const nowStr = nowIso();
  const res = await db
    .prepare(
      `SELECT p.*
       FROM pending_tweets p
       JOIN accounts a ON a.account_key = p.account_key
       WHERE a.is_monitored = 1
         AND a.status != 'paused'
         AND (p.next_retry_at IS NULL OR p.next_retry_at <= ?)
         AND (p.claimed_until IS NULL OR p.claimed_until <= ?)
       ORDER BY COALESCE(p.next_retry_at, '') ASC, p.discovered_at ASC
       LIMIT ?`
    )
    .bind(nowStr, nowStr, Math.max(1, Number(limit) || 3))
    .all();
  return (res?.results || []).map((r) => ({
    tweetId: String(r.tweet_id),
    accountKey: normUser(r.account_key),
    username: r.username,
    sourceProvider: r.source_provider,
    retryCount: Number(r.retry_count) || 0,
    nextRetryAt: r.next_retry_at || null,
    claimedBy: r.claimed_by || null,
    claimedUntil: r.claimed_until || null,
    lastErrorCode: r.last_error_code || null,
    lastError: r.last_error || null,
    discoveredAt: r.discovered_at,
    updatedAt: r.updated_at,
  }));
}

export async function claimPendingTweet(db, tweetId, claimOwner, leaseSeconds = 90) {
  const now = new Date();
  const nowStr = now.toISOString();
  const expiresStr = new Date(now.getTime() + Math.max(10, Number(leaseSeconds) || 90) * 1000).toISOString();
  const result = await db
    .prepare(
      `UPDATE pending_tweets
       SET claimed_by = ?, claimed_until = ?, updated_at = ?
       WHERE tweet_id = ?
         AND (claimed_until IS NULL OR claimed_until <= ?)`
    )
    .bind(String(claimOwner), expiresStr, nowStr, String(tweetId), nowStr)
    .run();
  return Number(result?.meta?.changes || 0) === 1;
}

export async function releasePendingTweetClaim(db, tweetId, claimOwner = null) {
  const tid = String(tweetId);
  if (claimOwner) {
    await db
      .prepare(
        `UPDATE pending_tweets
         SET claimed_by = NULL, claimed_until = NULL, updated_at = ?
         WHERE tweet_id = ? AND claimed_by = ?`
      )
      .bind(nowIso(), tid, String(claimOwner))
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE pending_tweets
       SET claimed_by = NULL, claimed_until = NULL, updated_at = ?
       WHERE tweet_id = ?`
    )
    .bind(nowIso(), tid)
    .run();
}

export async function deletePendingTweet(db, tweetId) {
  await db.prepare('DELETE FROM pending_tweets WHERE tweet_id = ?').bind(String(tweetId)).run();
}

export async function getPendingTweetsCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM pending_tweets').first();
  return Number(row?.cnt || 0);
}

export async function recordPendingTweetFailure(
  db,
  item,
  { errorCode = 'PROVIDER_ALL_FAILED', error = '', maxRetries = 5 } = {}
) {
  const tid = String(item.tweetId);
  const existing = await db.prepare('SELECT * FROM pending_tweets WHERE tweet_id = ?').bind(tid).first();
  if (!existing) {
    return { movedToDlq: false, retryCount: 0, nextRetryAt: null, missing: true };
  }
  const retryCount = (Number(existing.retry_count) || 0) + 1;
  const safeErr = String(error || '').slice(0, 400);
  const ts = nowIso();

  if (retryCount >= maxRetries) {
    const dlqPayload = {
      needsHydration: true,
      tweetId: tid,
      accountKey: normUser(existing.account_key),
      username: cleanUsername(existing.username || existing.account_key),
      sourceProvider: String(existing.source_provider || 'rss'),
      discoveredAt: String(existing.discovered_at || ts),
    };
    await db.batch([
      db.prepare('DELETE FROM pending_tweets WHERE tweet_id = ?').bind(tid),
      db
        .prepare(
          `INSERT INTO dead_letter (tweet_id, account_key, payload_json, retry_count, last_error_code, last_error, failed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tweet_id) DO UPDATE SET
             payload_json = excluded.payload_json,
             retry_count = excluded.retry_count,
             last_error_code = excluded.last_error_code,
             last_error = excluded.last_error,
             failed_at = excluded.failed_at`
        )
        .bind(
          tid,
          dlqPayload.accountKey,
          JSON.stringify(dlqPayload),
          retryCount,
          String(errorCode),
          safeErr,
          ts
        ),
    ]);
    return { movedToDlq: true, retryCount, nextRetryAt: null, dlqPayload };
  }

  const delayMs = RETRY_BACKOFF_MINUTES[Math.min(RETRY_BACKOFF_MINUTES.length - 1, retryCount - 1)] * 60 * 1000;
  const nextRetryAt = new Date(Date.now() + delayMs).toISOString();
  await db
    .prepare(
      `UPDATE pending_tweets
       SET retry_count = ?, next_retry_at = ?, claimed_by = NULL, claimed_until = NULL,
           last_error_code = ?, last_error = ?, updated_at = ?
       WHERE tweet_id = ?`
    )
    .bind(retryCount, nextRetryAt, String(errorCode), safeErr, ts, tid)
    .run();
  return { movedToDlq: false, retryCount, nextRetryAt };
}

export async function recordProviderMetric(
  db,
  providerName,
  { ok = true, empty200 = false, badSchema = false, latencyMs = 0, errorCode = null } = {}
) {
  const name = String(providerName || '').trim().toLowerCase();
  if (!name) return;
  const ts = nowIso();
  const safeLatency = Math.max(0, Math.round(Number(latencyMs) || 0));
  const okInc = ok ? 1 : 0;
  const failInc = ok ? 0 : 1;
  const emptyInc = empty200 ? 1 : 0;
  const badSchemaInc = badSchema ? 1 : 0;
  const lastOk = ok ? ts : null;
  const lastFail = ok ? null : ts;
  const safeErrCode = errorCode ? String(errorCode).slice(0, 64) : null;

  await db
    .prepare(
      `INSERT INTO provider_metrics (
        provider_name, total_requests, success_count, failure_count,
        empty_200_count, bad_schema_count, total_latency_ms,
        last_success_at, last_failure_at, last_error_code, updated_at
      ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_name) DO UPDATE SET
        total_requests = provider_metrics.total_requests + 1,
        success_count = provider_metrics.success_count + excluded.success_count,
        failure_count = provider_metrics.failure_count + excluded.failure_count,
        empty_200_count = provider_metrics.empty_200_count + excluded.empty_200_count,
        bad_schema_count = provider_metrics.bad_schema_count + excluded.bad_schema_count,
        total_latency_ms = provider_metrics.total_latency_ms + excluded.total_latency_ms,
        last_success_at = COALESCE(excluded.last_success_at, provider_metrics.last_success_at),
        last_failure_at = COALESCE(excluded.last_failure_at, provider_metrics.last_failure_at),
        last_error_code = CASE WHEN excluded.failure_count = 1 THEN excluded.last_error_code ELSE provider_metrics.last_error_code END,
        updated_at = excluded.updated_at`
    )
    .bind(name, okInc, failInc, emptyInc, badSchemaInc, safeLatency, lastOk, lastFail, safeErrCode, ts)
    .run();
}

export async function getAllProviderMetrics(db) {
  const res = await db.prepare('SELECT * FROM provider_metrics').all();
  const out = {};
  for (const r of res?.results || []) {
    const total = Number(r.total_requests) || 0;
    const totalLat = Number(r.total_latency_ms) || 0;
    out[String(r.provider_name)] = {
      totalRequests: total,
      successCount: Number(r.success_count) || 0,
      failureCount: Number(r.failure_count) || 0,
      empty200Count: Number(r.empty_200_count) || 0,
      badSchemaCount: Number(r.bad_schema_count) || 0,
      totalLatencyMs: totalLat,
      avgLatencyMs: total > 0 ? Math.round(totalLat / total) : 0,
      lastSuccessAt: r.last_success_at || null,
      lastFailureAt: r.last_failure_at || null,
      lastErrorCode: r.last_error_code || null,
    };
  }
  return out;
}

// --- Circuit Breaker (per-provider + backward-compatible alias stored in settings) ---

function circuitSettingKey(name = 'fx') {
  const clean = String(name || 'fx').trim().toLowerCase();
  if (clean === 'fx' || clean === 'fxtwitter') return 'circuit:fx';
  return `circuit:provider:${clean}`;
}

export async function getProviderCircuitState(db, name = 'fxtwitter') {
  const raw = await getSetting(db, circuitSettingKey(name));
  if (!raw) return { state: 'closed', failures: 0, openUntil: null, openCount: 0, lastRunId: null };
  try {
    const parsed = JSON.parse(raw);
    if (parsed.state === 'open' && parsed.openUntil && Date.parse(parsed.openUntil) <= Date.now()) {
      return {
        state: 'half-open',
        failures: Number(parsed.failures) || 0,
        openUntil: null,
        openCount: Number(parsed.openCount) || 1,
        lastRunId: parsed.lastRunId || null,
      };
    }
    return {
      state: parsed.state || 'closed',
      failures: Number(parsed.failures) || 0,
      openUntil: parsed.openUntil || null,
      openCount: Number(parsed.openCount) || 0,
      lastRunId: parsed.lastRunId || null,
    };
  } catch {
    return { state: 'closed', failures: 0, openUntil: null, openCount: 0, lastRunId: null };
  }
}

export async function recordProviderCircuitSuccess(db, name = 'fxtwitter') {
  await setSetting(
    db,
    circuitSettingKey(name),
    JSON.stringify({ state: 'closed', failures: 0, openUntil: null, openCount: 0, lastRunId: null })
  );
}

export async function recordProviderCircuitFailure(
  db,
  name = 'fxtwitter',
  { threshold = 5, cooldownSeconds = 180, maxCooldownSeconds = null, runId = null } = {}
) {
  const current = await getProviderCircuitState(db, name);
  if (runId && current.lastRunId === runId && current.state !== 'half-open') {
    return { ...current, justOpened: false, cappedForRun: true };
  }
  const failures = (current.state === 'half-open' ? threshold : current.failures) + 1;
  const opened = failures >= threshold;
  let next;
  if (opened) {
    const openCount = current.state === 'half-open' ? (Number(current.openCount) || 1) + 1 : 1;
    const effMax = Math.max(cooldownSeconds, Number(maxCooldownSeconds) || 600);
    const effCooldown =
      openCount === 1
        ? cooldownSeconds
        : openCount === 2
          ? Math.min(effMax, Math.max(cooldownSeconds, 300))
          : Math.min(effMax, Math.max(cooldownSeconds, 600));
    next = {
      state: 'open',
      failures,
      openUntil: new Date(Date.now() + effCooldown * 1000).toISOString(),
      openCount,
      lastRunId: runId || null,
    };
  } else {
    next = {
      state: 'closed',
      failures,
      openUntil: null,
      openCount: 0,
      lastRunId: runId || null,
    };
  }
  await setSetting(db, circuitSettingKey(name), JSON.stringify(next));
  return { ...next, justOpened: opened && current.state !== 'open', cappedForRun: false };
}

export async function getCircuitState(db, name = 'fx') {
  return getProviderCircuitState(db, name);
}

export async function recordCircuitSuccess(db, name = 'fx') {
  return recordProviderCircuitSuccess(db, name);
}

export async function recordCircuitFailure(db, name = 'fx', opts = {}) {
  return recordProviderCircuitFailure(db, name, opts);
}

// --- Resumable Backfill Jobs ---

export async function createOrUpdateBackfillJob(db, job) {
  const ts = nowIso();
  const jobId = job.jobId || `bf_${Date.now()}_${normUser(job.username)}`;
  const notifyChatId =
    job.notifyChatId !== undefined
      ? job.notifyChatId
        ? String(job.notifyChatId)
        : null
      : job.notify_chat_id
        ? String(job.notify_chat_id)
        : null;
  const forceResend =
    job.forceResend !== undefined
      ? job.forceResend
        ? 1
        : 0
      : job.force_resend !== undefined
        ? Number(job.force_resend)
          ? 1
          : 0
        : null;
  const skippedCount =
    job.skippedCount !== undefined
      ? Math.max(0, Number(job.skippedCount) || 0)
      : job.skipped_count !== undefined
        ? Math.max(0, Number(job.skipped_count) || 0)
        : 0;
  const completedReason =
    job.completedReason !== undefined
      ? job.completedReason
        ? String(job.completedReason)
        : null
      : job.completed_reason
        ? String(job.completed_reason)
        : null;
  await db
    .prepare(
      `INSERT INTO backfill_jobs (
        job_id, account_key, username, requested_count, delivered_count,
        cursor, status, last_error, created_at, updated_at,
        notify_chat_id, force_resend, skipped_count, completed_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        requested_count = excluded.requested_count,
        delivered_count = excluded.delivered_count,
        cursor = excluded.cursor,
        status = excluded.status,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at,
        notify_chat_id = COALESCE(excluded.notify_chat_id, backfill_jobs.notify_chat_id),
        force_resend = COALESCE(?, backfill_jobs.force_resend),
        skipped_count = excluded.skipped_count,
        completed_reason = COALESCE(excluded.completed_reason, backfill_jobs.completed_reason)`
    )
    .bind(
      jobId,
      normUser(job.username),
      cleanUsername(job.username),
      Math.max(1, Number(job.requestedCount) || 2),
      Math.max(0, Number(job.deliveredCount) || 0),
      job.cursor || null,
      job.status || 'running',
      job.lastError ? String(job.lastError).slice(0, 300) : null,
      job.createdAt || ts,
      ts,
      notifyChatId,
      forceResend ?? 0,
      skippedCount,
      completedReason,
      forceResend
    )
    .run();
  return jobId;
}

export async function cancelActiveBackfillJobsForAccount(
  db,
  accountKeyOrUsername,
  { exceptJobId = null, reason = 'superseded' } = {}
) {
  const key = normUser(accountKeyOrUsername);
  if (!key) return 0;
  const ts = nowIso();
  const stmt = exceptJobId
    ? db
        .prepare(
          `UPDATE backfill_jobs
           SET status = 'cancelled', completed_reason = ?, updated_at = ?
           WHERE account_key = ? AND job_id != ? AND status IN ('queued', 'running', 'paused')`
        )
        .bind(String(reason || 'superseded'), ts, key, String(exceptJobId))
    : db
        .prepare(
          `UPDATE backfill_jobs
           SET status = 'cancelled', completed_reason = ?, updated_at = ?
           WHERE account_key = ? AND status IN ('queued', 'running', 'paused')`
        )
        .bind(String(reason || 'superseded'), ts, key);
  const res = await stmt.run();
  return Number(res?.meta?.changes || 0);
}

export async function recordBackfillJobError(db, jobId, errorMessage) {
  if (!jobId) return 0;
  const ts = nowIso();
  const res = await db
    .prepare(
      `UPDATE backfill_jobs
       SET last_error = ?, updated_at = ?
       WHERE job_id = ?`
    )
    .bind(String(errorMessage || '').slice(0, 300), ts, String(jobId))
    .run();
  return Number(res?.meta?.changes || 0);
}

export async function getActiveBackfillJobs(db, limit = 3) {
  const res = await db
    .prepare(
      `SELECT * FROM backfill_jobs
       WHERE status IN ('queued', 'running')
       ORDER BY updated_at ASC
       LIMIT ?`
    )
    .bind(Math.max(1, limit))
    .all();
  return res?.results || [];
}

export async function listBackfillJobs(db, limit = 20) {
  const res = await db
    .prepare('SELECT * FROM backfill_jobs ORDER BY updated_at DESC LIMIT ?')
    .bind(Math.max(1, Math.min(50, limit)))
    .all();
  return res?.results || [];
}

const BACKFILL_RETRY_MINUTES = [5, 10, 15, 15, 15];
const BACKFILL_RETRY_MAX_FAILURES = 6;

export async function getBackfillJobById(db, jobId) {
  const clean = String(jobId || '').trim();
  if (!clean) return null;
  return db.prepare('SELECT * FROM backfill_jobs WHERE job_id = ?').bind(clean).first();
}

export async function getLatestResumableBackfillJob(db, usernameOrJobId) {
  const raw = String(usernameOrJobId || '').trim();
  if (!raw) return null;
  const byId = await db
    .prepare(
      `SELECT * FROM backfill_jobs
       WHERE job_id = ? AND status IN ('paused', 'running', 'queued', 'cancelled')
       LIMIT 1`
    )
    .bind(raw)
    .first();
  if (byId) return byId;

  const key = normUser(raw);
  return db
    .prepare(
      `SELECT * FROM backfill_jobs
       WHERE account_key = ? AND status IN ('paused', 'running', 'queued', 'cancelled')
       ORDER BY CASE status
         WHEN 'paused' THEN 0
         WHEN 'running' THEN 1
         WHEN 'queued' THEN 1
         ELSE 2
       END ASC, updated_at DESC
       LIMIT 1`
    )
    .bind(key)
    .first();
}

export async function getBackfillRetryMeta(db, jobId) {
  const clean = String(jobId || '').trim();
  if (!clean) return null;
  const raw = await getSetting(db, `bf_retry:${clean}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      count: Math.max(0, Number(parsed.count) || 0),
      nextRetryAt: parsed.nextRetryAt ? String(parsed.nextRetryAt) : null,
    };
  } catch {
    return null;
  }
}

export async function recordBackfillRetryBackoff(db, jobId, { nowMs = Date.now() } = {}) {
  const clean = String(jobId || '').trim();
  const prev = await getBackfillRetryMeta(db, clean);
  const count = (prev?.count || 0) + 1;
  const exhausted = count >= BACKFILL_RETRY_MAX_FAILURES;
  const delayMin = BACKFILL_RETRY_MINUTES[Math.min(BACKFILL_RETRY_MINUTES.length - 1, Math.max(0, count - 1))];
  const nextRetryAt = exhausted ? null : new Date(nowMs + delayMin * 60 * 1000).toISOString();
  await setSetting(db, `bf_retry:${clean}`, JSON.stringify({ count, nextRetryAt }));
  return { count, delayMin, nextRetryAt, exhausted };
}

export async function clearBackfillRetryMeta(db, jobId) {
  const clean = String(jobId || '').trim();
  if (!clean) return;
  await db.prepare('DELETE FROM settings WHERE key = ?').bind(`bf_retry:${clean}`).run();
}

export async function isBackfillJobDue(db, jobId, nowMs = Date.now()) {
  const meta = await getBackfillRetryMeta(db, jobId);
  if (!meta?.nextRetryAt) return true;
  const targetMs = Date.parse(meta.nextRetryAt);
  if (!Number.isFinite(targetMs)) return true;
  return nowMs >= targetMs;
}

export async function updateBackfillJobStatus(db, usernameOrJobId, status, extra = {}) {
  const raw = String(usernameOrJobId || '').trim();
  const key = normUser(raw);
  const ts = nowIso();
  const shouldClearError = Boolean(extra.clearError) || (Object.prototype.hasOwnProperty.call(extra, 'lastError') && extra.lastError === null);
  const hasExplicitError = !shouldClearError && Object.prototype.hasOwnProperty.call(extra, 'lastError') && extra.lastError !== undefined;
  const allowedStatuses =
    status === 'running'
      ? "('queued', 'running', 'paused', 'cancelled')"
      : "('queued', 'running', 'paused')";

  let result;
  if (shouldClearError) {
    result = await db
      .prepare(
        `UPDATE backfill_jobs
         SET status = ?, last_error = NULL, updated_at = ?
         WHERE job_id = ? OR (account_key = ? AND status IN ${allowedStatuses})`
      )
      .bind(status, ts, raw, key)
      .run();
  } else if (hasExplicitError) {
    result = await db
      .prepare(
        `UPDATE backfill_jobs
         SET status = ?, last_error = ?, updated_at = ?
         WHERE job_id = ? OR (account_key = ? AND status IN ${allowedStatuses})`
      )
      .bind(status, String(extra.lastError).slice(0, 300), ts, raw, key)
      .run();
  } else {
    result = await db
      .prepare(
        `UPDATE backfill_jobs
         SET status = ?, updated_at = ?
         WHERE job_id = ? OR (account_key = ? AND status IN ${allowedStatuses})`
      )
      .bind(status, ts, raw, key)
      .run();
  }
  return Number(result?.meta?.changes || 0);
}

// --- Poll Runs & Error Logs ---

export async function recordPollRun(db, stats) {
  await db
    .prepare(
      `INSERT INTO poll_runs (
        run_id, source, started_at, finished_at, duration_ms, accounts_total,
        failed_accounts_json, fetched, delivered, failed, deferred, subrequests_used
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      String(stats.runId),
      String(stats.source || 'cron'),
      String(stats.startedAt || nowIso()),
      String(stats.finishedAt || nowIso()),
      Number(stats.durationMs) || 0,
      Number(stats.accountsTotal) || 0,
      JSON.stringify(stats.failedAccounts || []),
      Number(stats.fetched) || 0,
      Number(stats.delivered) || 0,
      Number(stats.failed) || 0,
      Number(stats.deferred) || 0,
      Number(stats.subrequestsUsed) || 0
    )
    .run();
}

export async function runPeriodicMaintenance(db, { intervalMinutes = 120, force = false, nowMs = Date.now() } = {}) {
  if (!force) {
    const last = await getSetting(db, 'last_prune_at');
    if (last) {
      const elapsedMs = nowMs - Date.parse(last);
      if (Number.isFinite(elapsedMs) && elapsedMs < intervalMinutes * 60 * 1000) {
        return { skipped: true };
      }
    }
  }
  const mediaPruned = await pruneSentMedia(db, MAX_SENT_ENTRIES);
  const runsRes = await db
    .prepare('DELETE FROM poll_runs WHERE run_id NOT IN (SELECT run_id FROM poll_runs ORDER BY started_at DESC LIMIT 200)')
    .run();
  const logsRes = await db
    .prepare('DELETE FROM error_logs WHERE id NOT IN (SELECT id FROM error_logs ORDER BY id DESC LIMIT 500)')
    .run();
  const cutoffIso = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();
  const alertsRes = await db
    .prepare('DELETE FROM alert_cooldowns WHERE last_sent_at < ?')
    .bind(cutoffIso)
    .run();
  const dailyCutoffDay = utcDayString(nowMs - 35 * 86400 * 1000);
  const dailyRes = await db
    .prepare('DELETE FROM account_daily_stats WHERE day_utc < ?')
    .bind(dailyCutoffDay)
    .run();
  // Clean orphaned bf_retry:* settings whose job is done/cancelled/missing
  const bfRetryRows = await db
    .prepare("SELECT key FROM settings WHERE key LIKE 'bf_retry:%'")
    .all();
  let bfRetryPruned = 0;
  for (const r of bfRetryRows?.results || []) {
    const jid = String(r.key).slice('bf_retry:'.length);
    const job = jid
      ? await db
          .prepare("SELECT status FROM backfill_jobs WHERE job_id = ? AND status IN ('queued', 'running', 'paused')")
          .bind(jid)
          .first()
      : null;
    if (!job) {
      await db.prepare('DELETE FROM settings WHERE key = ?').bind(r.key).run();
      bfRetryPruned++;
    }
  }
  await setSetting(db, 'last_prune_at', nowIso());
  return {
    skipped: false,
    mediaPruned,
    runsPruned: Number(runsRes?.meta?.changes || 0),
    logsPruned: Number(logsRes?.meta?.changes || 0),
    alertsPruned: Number(alertsRes?.meta?.changes || 0),
    dailyStatsPruned: Number(dailyRes?.meta?.changes || 0),
    bfRetryPruned,
  };
}

export async function insertErrorLog(db, entry) {
  await db
    .prepare(
      `INSERT INTO error_logs (ts, run_id, component, account_key, tweet_id, chat_id, error_code, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      entry.ts || nowIso(),
      entry.runId || null,
      String(entry.component || 'worker'),
      entry.accountKey ? normUser(entry.accountKey) : null,
      entry.tweetId ? String(entry.tweetId) : null,
      entry.chatId ? String(entry.chatId) : null,
      String(entry.errorCode || 'UNKNOWN'),
      String(entry.reason || '').slice(0, 500)
    )
    .run();
}

export async function queryLogs(db, { type = 'errors', account = null, code = null, limit = 20 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  if (type === 'runs') {
    const res = await db
      .prepare('SELECT * FROM poll_runs ORDER BY started_at DESC LIMIT ?')
      .bind(safeLimit)
      .all();
    return (res?.results || []).map((r) => ({
      ...r,
      failedAccounts: parseJsonArray(r.failed_accounts_json),
    }));
  }

  const clauses = [];
  const params = [];
  if (account) {
    clauses.push('account_key = ?');
    params.push(normUser(account));
  }
  if (code) {
    clauses.push('error_code = ?');
    params.push(String(code).trim().toUpperCase());
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(safeLimit);
  const res = await db
    .prepare(`SELECT * FROM error_logs ${where} ORDER BY id DESC LIMIT ?`)
    .bind(...params)
    .all();
  return res?.results || [];
}

// --- Maintenance & Locking ---

export async function pruneSentMedia(db, maxEntries = MAX_SENT_ENTRIES) {
  const count = await getTrackedMediaCount(db);
  if (count <= maxEntries) return 0;
  const excess = count - maxEntries;
  const result = await db
    .prepare(
      `DELETE FROM sent_media
       WHERE rowid IN (
         SELECT rowid FROM sent_media
         WHERE tweet_id NOT IN (SELECT tweet_id FROM retry_queue)
           AND tweet_id NOT IN (SELECT tweet_id FROM dead_letter)
           AND tweet_id NOT IN (SELECT tweet_id FROM pending_tweets)
         ORDER BY created_at ASC
         LIMIT ?
       )`
    )
    .bind(excess)
    .run();
  return Number(result?.meta?.changes || 0);
}

export async function acquirePollLock(db, lockName = 'poll', runId = 'manual', source = 'cron', ttlSeconds = 90) {
  const now = new Date();
  const nowStr = now.toISOString();
  const expiresStr = new Date(now.getTime() + Math.max(10, Number(ttlSeconds) || 90) * 1000).toISOString();

  await db
    .prepare('DELETE FROM poll_locks WHERE lock_name = ? AND expires_at <= ?')
    .bind(lockName, nowStr)
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO poll_locks (lock_name, run_id, source, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(lockName, runId, source, nowStr, expiresStr)
    .run();

  const row = await db
    .prepare('SELECT run_id FROM poll_locks WHERE lock_name = ?')
    .bind(lockName)
    .first();
  return row?.run_id === runId;
}

export async function releasePollLock(db, lockName = 'poll', runId = 'manual') {
  await db
    .prepare('DELETE FROM poll_locks WHERE lock_name = ? AND run_id = ?')
    .bind(lockName, runId)
    .run();
}

// --- Backup & Restore ---

export async function exportBackup(db, env, { full = false } = {}) {
  const sentLimit = full ? MAX_SENT_ENTRIES : EXPORT_DEFAULT_SENT_ENTRIES;
  const [settingsRes, accountsRes, chatsRes, sentRes, retryRes, dlqRes, jobsRes, pendingRes] = await Promise.all([
    db.prepare('SELECT key, value, updated_at FROM settings ORDER BY key ASC').all(),
    db.prepare('SELECT * FROM accounts ORDER BY account_key ASC').all(),
    db.prepare('SELECT * FROM recipient_chats ORDER BY chat_id ASC').all(),
    db.prepare('SELECT * FROM sent_media ORDER BY created_at DESC LIMIT ?').bind(sentLimit).all(),
    db.prepare('SELECT * FROM retry_queue ORDER BY updated_at ASC').all(),
    db.prepare('SELECT * FROM dead_letter ORDER BY failed_at DESC').all(),
    db.prepare('SELECT * FROM backfill_jobs ORDER BY updated_at DESC').all(),
    db.prepare('SELECT * FROM pending_tweets ORDER BY discovered_at ASC').all(),
  ]);

  return {
    version: 2,
    exportedAt: nowIso(),
    settings: settingsRes?.results || [],
    accounts: accountsRes?.results || [],
    recipientChats: chatsRes?.results || [],
    sentMedia: sentRes?.results || [],
    retryQueue: retryRes?.results || [],
    deadLetter: dlqRes?.results || [],
    backfillJobs: jobsRes?.results || [],
    pendingTweets: pendingRes?.results || [],
    meta: {
      effectiveAccounts: await getEffectiveAccounts(db, env),
      effectiveRecipients: await getEffectiveRecipients(db, env),
    },
  };
}

const EXPORTABLE_BACKUP_TABLES = new Set([
  'settings',
  'accounts',
  'recipient_chats',
  'sent_media',
  'retry_queue',
  'dead_letter',
  'backfill_jobs',
  'pending_tweets',
]);

export async function exportBackupTablePage(db, { table, limit = 1000, cursor = 0 } = {}) {
  const cleanTable = String(table || '').trim();
  if (!EXPORTABLE_BACKUP_TABLES.has(cleanTable)) {
    throw new Error(`Unsupported export table: ${cleanTable}`);
  }
  const safeLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 1000)));
  const safeCursor = Math.max(0, Math.floor(Number(cursor) || 0));
  const res = await db
    .prepare(`SELECT rowid AS _rowid, * FROM ${cleanTable} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`)
    .bind(safeCursor, safeLimit + 1)
    .all();
  const rawRows = res?.results || [];
  const hasMore = rawRows.length > safeLimit;
  const pageRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
  const nextCursor = pageRows.length ? Number(pageRows[pageRows.length - 1]._rowid) || safeCursor : safeCursor;
  const rows = pageRows.map(({ _rowid, ...rest }) => rest);
  return {
    table: cleanTable,
    rows,
    nextCursor: hasMore ? nextCursor : null,
    hasMore,
  };
}

export function validateBackupPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Backup payload must be a JSON object');
  }
  if (Number(payload.version) !== 2) {
    throw new Error(`Unsupported backup version: ${payload.version}. Expected 2.`);
  }
  const requiredArrays = ['settings', 'accounts', 'recipientChats', 'sentMedia'];
  for (const field of requiredArrays) {
    if (!Array.isArray(payload[field])) {
      throw new Error(`Backup field "${field}" must be an array`);
    }
  }
}

function assertValidJsonString(raw, fieldName) {
  if (raw === null || raw === undefined || raw === '') return;
  if (typeof raw !== 'string') {
    throw new Error(`Backup field "${fieldName}" must be a JSON string`);
  }
  try {
    JSON.parse(raw);
  } catch {
    throw new Error(`Backup field "${fieldName}" contains invalid JSON`);
  }
}

export function validateBackupPayloadStrict(payload) {
  validateBackupPayload(payload);
  for (const [i, row] of payload.settings.entries()) {
    if (!row || typeof row !== 'object' || !String(row.key || '').trim()) {
      throw new Error(`settings[${i}] is missing required key`);
    }
  }
  for (const [i, row] of payload.accounts.entries()) {
    if (!row || typeof row !== 'object' || !String(row.account_key || '').trim() || !String(row.username || '').trim()) {
      throw new Error(`accounts[${i}] is missing required account_key or username`);
    }
    assertValidJsonString(row.aliases_json, `accounts[${i}].aliases_json`);
    assertValidJsonString(row.keyword_allow_json, `accounts[${i}].keyword_allow_json`);
    assertValidJsonString(row.keyword_block_json, `accounts[${i}].keyword_block_json`);
    if (row.sent_count !== undefined && !Number.isFinite(Number(row.sent_count))) {
      throw new Error(`accounts[${i}].sent_count must be numeric`);
    }
  }
  for (const [i, row] of payload.recipientChats.entries()) {
    if (!row || typeof row !== 'object' || !String(row.chat_id || '').trim()) {
      throw new Error(`recipientChats[${i}] is missing required chat_id`);
    }
    assertValidJsonString(row.allowed_accounts_json, `recipientChats[${i}].allowed_accounts_json`);
  }
  for (const [i, row] of payload.sentMedia.entries()) {
    if (!row || typeof row !== 'object' || !String(row.tweet_id || '').trim() || !String(row.media_id || '').trim()) {
      throw new Error(`sentMedia[${i}] is missing required tweet_id or media_id`);
    }
  }
  for (const [i, row] of (payload.retryQueue || []).entries()) {
    if (!row || typeof row !== 'object' || !String(row.tweet_id || '').trim()) {
      throw new Error(`retryQueue[${i}] is missing required tweet_id`);
    }
    assertValidJsonString(row.payload_json, `retryQueue[${i}].payload_json`);
  }
  for (const [i, row] of (payload.deadLetter || []).entries()) {
    if (!row || typeof row !== 'object' || !String(row.tweet_id || '').trim()) {
      throw new Error(`deadLetter[${i}] is missing required tweet_id`);
    }
    assertValidJsonString(row.payload_json, `deadLetter[${i}].payload_json`);
  }
  for (const [i, row] of (payload.backfillJobs || []).entries()) {
    if (!row || typeof row !== 'object' || !String(row.job_id || '').trim()) {
      throw new Error(`backfillJobs[${i}] is missing required job_id`);
    }
  }
  for (const [i, row] of (payload.pendingTweets || []).entries()) {
    if (!row || typeof row !== 'object' || !String(row.tweet_id || '').trim()) {
      throw new Error(`pendingTweets[${i}] is missing required tweet_id`);
    }
  }
}

function buildRestoreUpsertStatements(db, payload, ts) {
  const stmts = [];
  for (const row of payload.settings) {
    if (!row?.key) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind(String(row.key), String(row.value ?? ''), row.updated_at || ts)
    );
  }
  for (const row of payload.accounts) {
    if (!row?.account_key || !row?.username) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO accounts (
            account_key, username, x_user_id, aliases_json, status, is_monitored,
            last_tweet_id, last_checked_at, last_success_at, consecutive_errors,
            consecutive_404, next_poll_at, last_error_code, last_error, sent_count, added_at,
            sensitive_mode, media_types_override, include_reposts, include_quotes,
            keyword_allow_json, keyword_block_json,
            poll_mode, poll_interval_sec, next_scheduled_poll_at, last_new_tweet_at,
            empty_polls_streak, adaptive_interval_sec, include_replies
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_key) DO UPDATE SET
            username = excluded.username,
            x_user_id = excluded.x_user_id,
            aliases_json = excluded.aliases_json,
            status = excluded.status,
            is_monitored = excluded.is_monitored,
            last_tweet_id = excluded.last_tweet_id,
            last_checked_at = excluded.last_checked_at,
            last_success_at = excluded.last_success_at,
            consecutive_errors = excluded.consecutive_errors,
            consecutive_404 = excluded.consecutive_404,
            next_poll_at = excluded.next_poll_at,
            last_error_code = excluded.last_error_code,
            last_error = excluded.last_error,
            sent_count = excluded.sent_count,
            added_at = excluded.added_at,
            sensitive_mode = excluded.sensitive_mode,
            media_types_override = excluded.media_types_override,
            include_reposts = excluded.include_reposts,
            include_quotes = excluded.include_quotes,
            keyword_allow_json = excluded.keyword_allow_json,
            keyword_block_json = excluded.keyword_block_json,
            poll_mode = excluded.poll_mode,
            poll_interval_sec = excluded.poll_interval_sec,
            next_scheduled_poll_at = excluded.next_scheduled_poll_at,
            last_new_tweet_at = excluded.last_new_tweet_at,
            empty_polls_streak = excluded.empty_polls_streak,
            adaptive_interval_sec = excluded.adaptive_interval_sec,
            include_replies = excluded.include_replies`
        )
        .bind(
          normUser(row.account_key),
          cleanUsername(row.username),
          row.x_user_id || null,
          row.aliases_json || '[]',
          row.status || 'active',
          row.is_monitored === undefined ? 1 : Number(row.is_monitored) ? 1 : 0,
          row.last_tweet_id || null,
          row.last_checked_at || null,
          row.last_success_at || null,
          Number(row.consecutive_errors) || 0,
          Number(row.consecutive_404) || 0,
          row.next_poll_at || null,
          row.last_error_code || null,
          row.last_error || null,
          Number(row.sent_count) || 0,
          row.added_at || ts,
          row.sensitive_mode || null,
          row.media_types_override || null,
          row.include_reposts === undefined ? null : row.include_reposts,
          row.include_quotes === undefined ? null : row.include_quotes,
          row.keyword_allow_json || null,
          row.keyword_block_json || null,
          row.poll_mode === 'fixed' ? 'fixed' : row.poll_mode === 'adaptive' ? 'adaptive' : 'global',
          row.poll_interval_sec === undefined ? null : row.poll_interval_sec,
          row.next_scheduled_poll_at || null,
          row.last_new_tweet_at || null,
          Math.max(0, Number(row.empty_polls_streak) || 0),
          row.adaptive_interval_sec === undefined || row.adaptive_interval_sec === null
            ? null
            : Number(row.adaptive_interval_sec) || null,
          row.include_replies === undefined || row.include_replies === null ? null : Number(row.include_replies) ? 1 : 0
        )
    );
  }
  for (const row of payload.recipientChats) {
    if (!row?.chat_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT INTO recipient_chats (chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id) DO UPDATE SET
             title = excluded.title,
             chat_type = excluded.chat_type,
             status = excluded.status,
             allowed_accounts_json = excluded.allowed_accounts_json,
             added_at = excluded.added_at,
             thread_id = excluded.thread_id,
             topic_title = excluded.topic_title,
             allowed_media_types = excluded.allowed_media_types`
        )
        .bind(
          String(row.chat_id),
          row.title || null,
          row.chat_type || null,
          row.status || 'active',
          row.allowed_accounts_json || null,
          row.added_at || ts,
          row.thread_id ?? null,
          row.topic_title || null,
          row.allowed_media_types ? String(row.allowed_media_types) : null
        )
    );
  }
  for (const row of payload.sentMedia) {
    if (!row?.tweet_id || !row?.media_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(
          String(row.tweet_id),
          String(row.media_id),
          String(row.chat_id || '*'),
          normUser(row.account_key || ''),
          String(row.status || 'sent'),
          row.created_at || ts
        )
    );
  }
  for (const row of payload.retryQueue || []) {
    if (!row?.tweet_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO retry_queue (tweet_id, account_key, payload_json, retry_count, next_retry_at, last_error_code, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          String(row.tweet_id),
          normUser(row.account_key || ''),
          String(row.payload_json || '{}'),
          Number(row.retry_count) || 0,
          row.next_retry_at || null,
          row.last_error_code || null,
          row.last_error || null,
          row.updated_at || ts
        )
    );
  }
  for (const row of payload.deadLetter || []) {
    if (!row?.tweet_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO dead_letter (tweet_id, account_key, payload_json, retry_count, last_error_code, last_error, failed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          String(row.tweet_id),
          normUser(row.account_key || ''),
          String(row.payload_json || '{}'),
          Number(row.retry_count) || 0,
          row.last_error_code || null,
          row.last_error || null,
          row.failed_at || ts
        )
    );
  }
  for (const row of payload.backfillJobs || []) {
    if (!row?.job_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO backfill_jobs (
            job_id, account_key, username, requested_count, delivered_count,
            cursor, status, last_error, created_at, updated_at,
            notify_chat_id, force_resend, skipped_count, completed_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          String(row.job_id),
          normUser(row.account_key || row.username || ''),
          cleanUsername(row.username || row.account_key || ''),
          Number(row.requested_count) || 0,
          Number(row.delivered_count) || 0,
          row.cursor || null,
          String(row.status || 'queued'),
          row.last_error || null,
          row.created_at || ts,
          row.updated_at || ts,
          row.notify_chat_id || null,
          Number(row.force_resend) ? 1 : 0,
          Math.max(0, Number(row.skipped_count) || 0),
          row.completed_reason || null
        )
    );
  }
  for (const row of payload.pendingTweets || []) {
    if (!row?.tweet_id) continue;
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO pending_tweets (
            tweet_id, account_key, username, source_provider,
            retry_count, next_retry_at, claimed_by, claimed_until,
            last_error_code, last_error, discovered_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`
        )
        .bind(
          String(row.tweet_id),
          normUser(row.account_key || row.username || ''),
          cleanUsername(row.username || row.account_key || ''),
          String(row.source_provider || 'rss'),
          Number(row.retry_count) || 0,
          row.next_retry_at || null,
          row.last_error_code || null,
          row.last_error || null,
          row.discovered_at || ts,
          row.updated_at || ts
        )
    );
  }
  return stmts;
}

async function pruneRestoredTableByKey(db, table, keyCol, keepKeys) {
  const existingRes = await db.prepare(`SELECT ${keyCol} AS k FROM ${table}`).all();
  const toDelete = [];
  for (const r of existingRes?.results || []) {
    if (!keepKeys.has(String(r.k))) toDelete.push(r.k);
  }
  if (!toDelete.length) return;
  const delStmts = toDelete.map((k) => db.prepare(`DELETE FROM ${table} WHERE ${keyCol} = ?`).bind(k));
  await runBatchChunked(db, delStmts, 50);
}

export async function restoreBackup(db, payload, { dryRun = false } = {}) {
  validateBackupPayloadStrict(payload);
  const counts = {
    settings: payload.settings.length,
    accounts: payload.accounts.length,
    recipientChats: payload.recipientChats.length,
    sentMedia: payload.sentMedia.length,
    retryQueue: Array.isArray(payload.retryQueue) ? payload.retryQueue.length : 0,
    deadLetter: Array.isArray(payload.deadLetter) ? payload.deadLetter.length : 0,
    backfillJobs: Array.isArray(payload.backfillJobs) ? payload.backfillJobs.length : 0,
    pendingTweets: Array.isArray(payload.pendingTweets) ? payload.pendingTweets.length : 0,
  };

  if (dryRun) {
    return { ok: true, restored: false, dryRun: true, counts };
  }

  const ts = nowIso();
  const upsertStmts = buildRestoreUpsertStatements(db, payload, ts);
  const schemaVersionStmt = db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(EXPECTED_SCHEMA_VERSION, ts);

  const deleteStmts = [
    db.prepare('DELETE FROM settings'),
    db.prepare('DELETE FROM accounts'),
    db.prepare('DELETE FROM recipient_chats'),
    db.prepare('DELETE FROM sent_media'),
    db.prepare('DELETE FROM retry_queue'),
    db.prepare('DELETE FROM dead_letter'),
    db.prepare('DELETE FROM backfill_jobs'),
    db.prepare('DELETE FROM pending_tweets'),
  ];

  // Atomic path: fits safely inside a single D1 batch transaction (<= 90 statements).
  if (deleteStmts.length + upsertStmts.length + 1 <= 90) {
    await db.batch([...deleteStmts, ...upsertStmts, schemaVersionStmt]);
    return { ok: true, restored: true, dryRun: false, counts, mode: 'atomic_batch' };
  }

  // Non-destructive path for large backups: upsert everything first, then prune stale keys.
  const runId = `restore_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await setSetting(db, 'restore_in_progress', runId);
  await runBatchChunked(db, upsertStmts, 50);

  await pruneRestoredTableByKey(
    db,
    'settings',
    'key',
    new Set([...payload.settings.map((r) => String(r.key)), 'schema_version', 'restore_in_progress'])
  );
  await pruneRestoredTableByKey(db, 'accounts', 'account_key', new Set(payload.accounts.map((r) => normUser(r.account_key))));
  await pruneRestoredTableByKey(db, 'recipient_chats', 'chat_id', new Set(payload.recipientChats.map((r) => String(r.chat_id))));
  await pruneRestoredTableByKey(db, 'retry_queue', 'tweet_id', new Set((payload.retryQueue || []).map((r) => String(r.tweet_id))));
  await pruneRestoredTableByKey(db, 'dead_letter', 'tweet_id', new Set((payload.deadLetter || []).map((r) => String(r.tweet_id))));
  await pruneRestoredTableByKey(db, 'backfill_jobs', 'job_id', new Set((payload.backfillJobs || []).map((r) => String(r.job_id))));
  await pruneRestoredTableByKey(db, 'pending_tweets', 'tweet_id', new Set((payload.pendingTweets || []).map((r) => String(r.tweet_id))));

  await db.batch([
    schemaVersionStmt,
    db.prepare("DELETE FROM settings WHERE key = 'restore_in_progress'"),
  ]);
  return { ok: true, restored: true, dryRun: false, counts, mode: 'upsert_then_prune' };
}
