import {
  RETRY_BACKOFF_MINUTES,
  cleanUsername,
  normUser,
  nowIso,
  runBatchChunked,
} from './helpers.js';
import { getSetting, setSetting } from './schema.js';
import { resolveAccountKey, resolveAccountRow } from './accounts.js';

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

export async function acquirePollLock(db, lockName = 'poll', runId = 'manual', source = 'cron', ttlSeconds = 90) {
  const now = new Date();
  const nowStr = now.toISOString();
  const expiresStr = new Date(now.getTime() + Math.max(10, Number(ttlSeconds) || 90) * 1000).toISOString();

  // Single atomic conditional upsert: acquires lock if missing or expired.
  const res = await db
    .prepare(
      `INSERT INTO poll_locks (lock_name, run_id, source, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(lock_name) DO UPDATE SET
         run_id = excluded.run_id,
         source = excluded.source,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at
       WHERE poll_locks.expires_at <= excluded.acquired_at`
    )
    .bind(lockName, runId, source, nowStr, expiresStr)
    .run();
  return Number(res?.meta?.changes || 0) === 1;
}

export async function releasePollLock(db, lockName = 'poll', runId = 'manual') {
  await db
    .prepare('DELETE FROM poll_locks WHERE lock_name = ? AND run_id = ?')
    .bind(lockName, runId)
    .run();
}

// --- Backup & Restore ---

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
