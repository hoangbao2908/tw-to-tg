import { isNewerId } from '../providers/contract.js';
import { DEFAULT_POLL_INTERVAL_SEC, clampPollIntervalSec } from '../scheduler.js';
import {
  ERROR_BACKOFF_MINUTES,
  cleanUsername,
  normUser,
  normalizeSensitiveMode,
  nowIso,
  parseAccountList,
  parseAllowedAccounts,
  parseJsonArray,
  parseKeywordList,
  runBatchChunked,
  utcDayString,
} from './helpers.js';
import { getSetting, setSetting } from './schema.js';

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
