import { isNewerId } from '../providers/contract.js';
import {
  cleanUsername,
  normUser,
  normalizeSensitiveMode,
  nowIso,
  parseJsonArray,
  parseKeywordList,
} from './helpers.js';
import { resolveAccountKey, resolveAccountRow } from './accounts.js';
import { getSetting } from './schema.js';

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
