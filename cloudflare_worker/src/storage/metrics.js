import {
  MAX_SENT_ENTRIES,
  normUser,
  nowIso,
  utcDayString,
} from './helpers.js';
import { pruneSentMedia } from './media.js';
import { getSetting, setSetting } from './schema.js';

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
