export const MIN_POLL_INTERVAL_SEC = 60;
export const MAX_POLL_INTERVAL_SEC = 86400;
export const DEFAULT_POLL_INTERVAL_SEC = 300;
export const SCHEDULE_GRACE_SEC = 15;

export const CF_FREE_LIMITS = Object.freeze({
  invocationsPerDay: 100000,
  subrequestsPerRun: 50,
  subrequestGuard: 40,
  d1ReadsPerDay: 5000000,
  d1WritesPerDay: 100000,
  fxSafePollsPerDay: 1500,
  fxModeratePollsPerDay: 3500,
});

export function getCronTickMinutes(env) {
  const raw = Number(env?.CRON_TICK_MINUTES);
  if (!Number.isFinite(raw) || raw < 1) return 5;
  return Math.min(60, Math.floor(raw));
}

export function clampPollIntervalSec(raw, fallback = DEFAULT_POLL_INTERVAL_SEC) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_POLL_INTERVAL_SEC, Math.min(MAX_POLL_INTERVAL_SEC, Math.floor(n)));
}

export function parseIntervalSeconds(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return null;
  const match = /^(\d+)\s*(s|sec|m|min|h|hr)?$/i.exec(str);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  const unit = (match[2] || 's').toLowerCase();
  let seconds = num;
  if (unit === 'm' || unit === 'min') seconds = num * 60;
  else if (unit === 'h' || unit === 'hr') seconds = num * 3600;

  if (seconds < MIN_POLL_INTERVAL_SEC || seconds > MAX_POLL_INTERVAL_SEC) {
    return {
      valid: false,
      reason: 'range',
      min: MIN_POLL_INTERVAL_SEC,
      max: MAX_POLL_INTERVAL_SEC,
      seconds,
    };
  }
  return { valid: true, seconds };
}

export function formatInterval(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s === 0) return '0s';
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

export function computeNextScheduledPollAt(intervalSec, baseMs = Date.now()) {
  const safeSec = clampPollIntervalSec(intervalSec, DEFAULT_POLL_INTERVAL_SEC);
  const effectiveDelaySec = Math.max(15, safeSec - SCHEDULE_GRACE_SEC);
  return new Date(baseMs + effectiveDelaySec * 1000).toISOString();
}

export function computeStaggeredSchedule(accountKeys, intervalSec, nowMs = Date.now()) {
  if (!Array.isArray(accountKeys) || accountKeys.length === 0) return [];
  const safeSec = clampPollIntervalSec(intervalSec, DEFAULT_POLL_INTERVAL_SEC);
  const count = accountKeys.length;
  return accountKeys.map((accountKey, i) => {
    const offsetSec = Math.floor((i * safeSec) / count);
    return {
      accountKey,
      offsetSec,
      nextScheduledPollAt: new Date(nowMs + offsetSec * 1000).toISOString(),
    };
  });
}

export function calculateResourceBudget({
  accounts = [],
  globalIntervalSec = DEFAULT_POLL_INTERVAL_SEC,
  cronTickMinutes = 5,
  activeChats = 1,
  avgSubreqPerAccount = 2.0,
  simulateGlobalIntervalSec = null,
} = {}) {
  const tickMin = Math.max(1, Math.min(60, Math.floor(Number(cronTickMinutes) || 5)));
  const tickSec = tickMin * 60;
  const effectiveGlobal = clampPollIntervalSec(
    simulateGlobalIntervalSec !== null && simulateGlobalIntervalSec !== undefined
      ? simulateGlobalIntervalSec
      : globalIntervalSec,
    DEFAULT_POLL_INTERVAL_SEC
  );
  const cronPerDay = 1440 / tickMin;
  const safeChats = Math.max(1, Number(activeChats) || 1);
  const safeAvgSubreq = Math.max(1, Number(avgSubreqPerAccount) || 2.0);

  const activeAccounts = (Array.isArray(accounts) ? accounts : []).filter(
    (a) => a && (a.isMonitored === undefined || a.isMonitored) && a.status !== 'paused'
  );
  const globalAccounts = activeAccounts.filter((a) => (a.pollMode || a.poll_mode || 'global') !== 'fixed');
  const fixedAccounts = activeAccounts.filter((a) => (a.pollMode || a.poll_mode) === 'fixed');
  const accountCount = activeAccounts.length;
  const belowCronTickWarning = effectiveGlobal < tickSec;

  if (accountCount === 0) {
    return {
      accountCount: 0,
      globalCount: 0,
      fixedCount: 0,
      globalIntervalSec: effectiveGlobal,
      cronTickMinutes: tickMin,
      cronPerDay,
      busyRunsPerDay: 0,
      pollsPerDay: 0,
      avgSubreqPerAccount: Number(safeAvgSubreq.toFixed(2)),
      estSubreqPerDay: 0,
      burstNoStagger: 0,
      burstStaggered: 0,
      estD1ReadsPerDay: Math.round(cronPerDay * 3),
      estD1WritesPerDay: 0,
      invocationsPct: Number(((cronPerDay / CF_FREE_LIMITS.invocationsPerDay) * 100).toFixed(2)),
      d1ReadsPct: Number((((cronPerDay * 3) / CF_FREE_LIMITS.d1ReadsPerDay) * 100).toFixed(2)),
      d1WritesPct: 0,
      belowCronTickWarning,
      risk: 'SAFE',
    };
  }

  let pollsPerDay = 0;
  for (const acc of activeAccounts) {
    const mode = acc.pollMode || acc.poll_mode || 'global';
    const fixedSec = Number(acc.pollIntervalSec ?? acc.poll_interval_sec);
    const chosenSec = mode === 'fixed' && Number.isFinite(fixedSec) && fixedSec > 0 ? fixedSec : effectiveGlobal;
    const clampedSec = Math.max(chosenSec, tickSec);
    pollsPerDay += 86400 / clampedSec;
  }

  const busyRunsPerDay = Math.min(cronPerDay, pollsPerDay);
  const estSubreqPerDay = Math.round(pollsPerDay * safeAvgSubreq);
  const burstNoStagger = accountCount * 3;
  const burstStaggered = Math.ceil(pollsPerDay / cronPerDay) * 3;
  const estD1WritesPerDay = Math.round(busyRunsPerDay * 4 + pollsPerDay * 2);
  const estD1ReadsPerDay = Math.round(cronPerDay * 12 + pollsPerDay * (15 + 2 * safeChats));

  const invocationsPct = Number(((cronPerDay / CF_FREE_LIMITS.invocationsPerDay) * 100).toFixed(2));
  const d1ReadsPct = Number(((estD1ReadsPerDay / CF_FREE_LIMITS.d1ReadsPerDay) * 100).toFixed(2));
  const d1WritesPct = Number(((estD1WritesPerDay / CF_FREE_LIMITS.d1WritesPerDay) * 100).toFixed(2));

  let risk = 'SAFE';
  if (
    invocationsPct > 75 ||
    d1ReadsPct > 75 ||
    d1WritesPct > 75 ||
    pollsPerDay > CF_FREE_LIMITS.fxModeratePollsPerDay ||
    burstStaggered > CF_FREE_LIMITS.subrequestGuard
  ) {
    risk = 'HIGH';
  } else if (
    invocationsPct >= 40 ||
    d1ReadsPct >= 40 ||
    d1WritesPct >= 40 ||
    pollsPerDay > CF_FREE_LIMITS.fxSafePollsPerDay ||
    burstStaggered >= 30
  ) {
    risk = 'MODERATE';
  }

  return {
    accountCount,
    globalCount: globalAccounts.length,
    fixedCount: fixedAccounts.length,
    globalIntervalSec: effectiveGlobal,
    cronTickMinutes: tickMin,
    cronPerDay,
    busyRunsPerDay: Math.round(busyRunsPerDay),
    pollsPerDay: Math.round(pollsPerDay),
    avgSubreqPerAccount: Number(safeAvgSubreq.toFixed(2)),
    estSubreqPerDay,
    burstNoStagger,
    burstStaggered,
    estD1ReadsPerDay,
    estD1WritesPerDay,
    invocationsPct,
    d1ReadsPct,
    d1WritesPct,
    belowCronTickWarning,
    risk,
  };
}
