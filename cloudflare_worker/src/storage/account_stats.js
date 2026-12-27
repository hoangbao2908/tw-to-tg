import {
  DEFAULT_POLL_INTERVAL_SEC,
  clampPollIntervalSec,
  computeStaggeredSchedule,
} from '../scheduler.js';
import {
  cleanUsername,
  normUser,
  normalizeSensitiveMode,
  nowIso,
  runBatchChunked,
  utcDayCutoff,
  utcDayString,
} from './helpers.js';
import { resolveAccountKey, resolveAccountRow, seedAccountsIfNeeded } from './accounts.js';
import { setGlobalPollIntervalSec } from './settings.js';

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
