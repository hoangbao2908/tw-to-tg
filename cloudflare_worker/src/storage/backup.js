import {
  EXPORT_DEFAULT_SENT_ENTRIES,
  MAX_SENT_ENTRIES,
  cleanUsername,
  normUser,
  nowIso,
  runBatchChunked,
} from './helpers.js';
import { EXPECTED_SCHEMA_VERSION, setSetting } from './schema.js';
import { getEffectiveAccounts } from './accounts.js';
import { getEffectiveRecipients } from './routing.js';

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
  // If a mid-restore failure happens during upsert, existing rows remain intact.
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

