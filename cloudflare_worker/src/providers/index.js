import { ErrorCodes } from '../retry.js';
import {
  getAllProviderMetrics,
  getProviderCircuitState,
  recordProviderCircuitFailure,
  recordProviderCircuitSuccess,
  recordProviderMetric,
} from '../storage.js';
import {
  fetchSingleStatusDetailed,
  fetchUserMediaWithCursor,
  getFxBaseUrls,
  getFxMirrorUrls,
  isFailoverEligible,
} from './fxtwitter.js';
import { fetchRssTimeline, getRssTemplates } from './rss.js';
import { fetchSyndicationStatusDetailed, fetchSyndicationTimeline } from './syndication.js';
import { fetchVxTwitterStatusDetailed } from './vxtwitter.js';

export const PROVIDER_NAMES = Object.freeze([
  'fxtwitter',
  'fxembed_mirror',
  'syndication_tl',
  'rss',
  'vxtwitter',
  'syndication_tweet',
]);

export function formatCircuitWait(openUntil, nowMs = Date.now()) {
  if (!openUntil) return '';
  const targetMs = Date.parse(openUntil);
  if (!Number.isFinite(targetMs)) return '';
  const remSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  if (remSec <= 0) return '0s';
  const mins = Math.floor(remSec / 60);
  const secs = remSec % 60;
  if (mins > 0 && secs > 0) return `${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m`;
  return `${secs}s`;
}

export async function resetProviderCircuits(db, target = 'all') {
  const clean = String(target || 'all').trim().toLowerCase();
  if (clean === 'all' || clean === '*') {
    for (const name of PROVIDER_NAMES) {
      await recordProviderCircuitSuccess(db, name);
    }
    return { ok: true, reset: [...PROVIDER_NAMES] };
  }
  const normalized = clean === 'fx' ? 'fxtwitter' : clean;
  if (!PROVIDER_NAMES.includes(normalized)) {
    return { ok: false, invalid: true, validNames: [...PROVIDER_NAMES] };
  }
  await recordProviderCircuitSuccess(db, normalized);
  return { ok: true, reset: [normalized] };
}

function envBool(env, key, defaultVal = true) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  return String(raw).trim().toLowerCase() !== 'false';
}

function isBadSchemaError(err) {
  if (!err?.errorCode) return false;
  return (
    err.errorCode === ErrorCodes.FX_BAD_SCHEMA ||
    err.errorCode === ErrorCodes.FX_BAD_JSON ||
    err.errorCode === ErrorCodes.VX_BAD_JSON ||
    err.errorCode === ErrorCodes.SYND_BOT_WALL ||
    err.errorCode === ErrorCodes.SYND_BAD_JSON ||
    err.errorCode === ErrorCodes.RSS_BAD_XML
  );
}

async function safeRecordProviderMetric(db, dryRun, name, data) {
  if (!db || dryRun) return;
  try {
    await recordProviderMetric(db, name, data);
  } catch (err) {
    console.warn(`Failed recording provider metric for ${name}: ${err?.message || err}`);
  }
}

function getProviderCircuitPolicy(env, name) {
  const baseThreshold = Math.max(2, Number(env?.CIRCUIT_THRESHOLD) || 5);
  const baseCooldown = Math.max(60, Number(env?.CIRCUIT_COOLDOWN_SECONDS) || 180);
  if (name === 'syndication_tl') {
    const cd = Math.max(baseCooldown, 1800);
    return { threshold: 2, cooldownSeconds: cd, maxCooldownSeconds: cd };
  }
  if (name === 'syndication_tweet' || name === 'rss') {
    const cd = Math.max(baseCooldown, 900);
    return { threshold: baseThreshold, cooldownSeconds: cd, maxCooldownSeconds: cd };
  }
  return {
    threshold: baseThreshold,
    cooldownSeconds: baseCooldown,
    maxCooldownSeconds: Math.max(baseCooldown, 600),
  };
}

export function getEnabledTimelineProviders(env) {
  const list = ['fxtwitter'];
  if (getFxMirrorUrls(env).length) list.push('fxembed_mirror');
  if (envBool(env, 'ENABLE_SYNDICATION_FALLBACK', true)) list.push('syndication_tl');
  if (getRssTemplates(env).length) list.push('rss');
  return list;
}

export async function getAllProviderStates(db, env) {
  const mirrorUrls = getFxMirrorUrls(env);
  const rssTemplates = getRssTemplates(env);
  const enabledMap = {
    fxtwitter: true,
    fxembed_mirror: mirrorUrls.length > 0,
    syndication_tl: envBool(env, 'ENABLE_SYNDICATION_FALLBACK', true),
    rss: rssTemplates.length > 0,
    vxtwitter: envBool(env, 'ENABLE_VXTWITTER_FALLBACK', true),
    syndication_tweet: envBool(env, 'ENABLE_SYNDICATION_FALLBACK', true),
  };

  let metricsMap = {};
  if (db) {
    try {
      metricsMap = await getAllProviderMetrics(db);
    } catch {
      metricsMap = {};
    }
  }

  const out = {};
  for (const name of PROVIDER_NAMES) {
    const state = db ? await getProviderCircuitState(db, name) : { state: 'closed', failures: 0, openUntil: null };
    out[name] = {
      enabled: enabledMap[name],
      ...state,
      metrics: metricsMap[name] || {
        totalRequests: 0,
        successCount: 0,
        failureCount: 0,
        empty200Count: 0,
        badSchemaCount: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastErrorCode: null,
      },
    };
  }
  return out;
}

export async function areAllTimelineProvidersOpen(db, env) {
  const enabled = getEnabledTimelineProviders(env);
  let openCount = 0;
  let soonestOpenUntil = null;
  for (const name of enabled) {
    const st = await getProviderCircuitState(db, name);
    if (st.state === 'open') {
      openCount++;
      if (st.openUntil && (!soonestOpenUntil || st.openUntil < soonestOpenUntil)) {
        soonestOpenUntil = st.openUntil;
      }
    }
  }
  return {
    allOpen: openCount === enabled.length && enabled.length > 0,
    openUntil: soonestOpenUntil,
    enabled,
  };
}

export async function fetchSingleTweetDetailed(
  username,
  tweetId,
  db,
  env,
  {
    allowedTypes = new Set(['photo', 'video', 'gif']),
    includeQuoteMedia = false,
    fetchImpl = fetch,
    dryRun = false,
  } = {}
) {
  const candidates = [{ name: 'fxtwitter', enabled: true }];
  if (envBool(env, 'ENABLE_VXTWITTER_FALLBACK', true)) {
    candidates.push({ name: 'vxtwitter', enabled: true });
  }
  if (envBool(env, 'ENABLE_SYNDICATION_FALLBACK', true)) {
    candidates.push({ name: 'syndication_tweet', enabled: true });
  }

  let sawConfirmedNotFound = false;
  let lastTransientErr = null;
  let triedAny = false;

  for (const p of candidates) {
    if (db) {
      const circuit = await getProviderCircuitState(db, p.name);
      if (circuit.state === 'open') continue;
    }
    triedAny = true;
    const t0 = Date.now();
    try {
      let res = null;
      if (p.name === 'fxtwitter') {
        const baseUrls = [...getFxBaseUrls(env), ...getFxMirrorUrls(env)];
        res = await fetchSingleStatusDetailed(username, tweetId, {
          baseUrls,
          allowedTypes,
          includeQuoteMedia,
          provider: 'fxtwitter',
          fetchImpl,
          maxAttempts: 1,
        });
      } else if (p.name === 'vxtwitter') {
        res = await fetchVxTwitterStatusDetailed(username, tweetId, {
          allowedTypes,
          fetchImpl,
        });
      } else if (p.name === 'syndication_tweet') {
        res = await fetchSyndicationStatusDetailed(tweetId, {
          username,
          allowedTypes,
          includeQuoteMedia,
          fetchImpl,
        });
      }

      const latencyMs = Math.max(0, Date.now() - t0);
      if (db && !dryRun) {
        await recordProviderCircuitSuccess(db, p.name);
      }
      await safeRecordProviderMetric(db, dryRun, p.name, { ok: true, latencyMs });

      if (res?.status === 'ok' && res.tweet) {
        return { status: 'ok', tweet: res.tweet, provider: p.name };
      }
      if (res?.status === 'no_media') {
        return { status: 'no_media', tweet: null, provider: p.name };
      }
      if (res?.status === 'not_found') {
        sawConfirmedNotFound = true;
      }
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      const latencyMs = Math.max(0, Date.now() - t0);
      const badSchema = isBadSchemaError(err);
      lastTransientErr = err;
      if (db && !dryRun && (isFailoverEligible(err) || err?.status === 403 || err?.errorCode === ErrorCodes.SYND_403)) {
        await recordProviderCircuitFailure(db, p.name, getProviderCircuitPolicy(env, p.name));
      }
      await safeRecordProviderMetric(db, dryRun, p.name, {
        ok: false,
        badSchema,
        latencyMs,
        errorCode: err?.errorCode || 'FETCH_ERROR',
      });
    }
  }

  // Only treat tweet as deleted when confirmed and no upstream/endpoint error obscured another provider.
  if (sawConfirmedNotFound && !lastTransientErr) {
    return { status: 'not_found', tweet: null };
  }
  if (!triedAny) {
    return {
      status: 'transient_error',
      tweet: null,
      errorCode: ErrorCodes.CIRCUIT_OPEN,
      error: 'All single-tweet providers are in open circuit state',
    };
  }
  if (lastTransientErr) {
    return {
      status: 'transient_error',
      tweet: null,
      errorCode: lastTransientErr.errorCode || ErrorCodes.PROVIDER_ALL_FAILED,
      error: lastTransientErr.message || 'Single-tweet hydration failed',
    };
  }
  return { status: 'not_found', tweet: null };
}

export async function fetchSingleTweetWithFallback(username, tweetId, db, env, options = {}) {
  const res = await fetchSingleTweetDetailed(username, tweetId, db, env, options);
  return res.status === 'ok' ? res.tweet : null;
}

export async function fetchTimelineWithFallback(
  accountOrUsername,
  db,
  env,
  {
    includeReposts = false,
    includeQuoteMedia = false,
    maxPages = 1,
    stopBeforeId = null,
    startCursor = null,
    autoExpandPages = false,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    dryRun = false,
    seenCheckFn = null,
    interactive = false,
    singleAccountInteractive = false,
    maxRssHydrate = 5,
    runId = null,
    baseDelayMs = undefined,
  } = {}
) {
  const username = typeof accountOrUsername === 'string' ? accountOrUsername : accountOrUsername.username;
  const xUserId = typeof accountOrUsername === 'object' ? accountOrUsername.xUserId || null : null;
  const accountStatus = typeof accountOrUsername === 'object' ? accountOrUsername.status || 'active' : 'active';
  const lastSuccessAt = typeof accountOrUsername === 'object' ? accountOrUsername.lastSuccessAt || null : null;
  const consecutiveErrors =
    typeof accountOrUsername === 'object' ? Number(accountOrUsername.consecutiveErrors) || 0 : 0;
  const lastOkMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;
  const recentlySucceeded = Number.isFinite(lastOkMs) && Date.now() - lastOkMs <= 2 * 3600 * 1000;

  const pipeline = getEnabledTimelineProviders(env);
  const mirrorUrls = getFxMirrorUrls(env);
  const rssTemplates = getRssTemplates(env);
  const hasMultiple = pipeline.length > 1;
  const isCursorBackfill = Boolean(startCursor);
  const fxTimeoutMs = singleAccountInteractive ? 8000 : interactive ? 10000 : 15000;
  const syndTimeoutMs = interactive ? 7000 : 12000;
  const effBaseDelayMs = baseDelayMs !== undefined ? baseDelayMs : singleAccountInteractive ? 500 : undefined;

  let primaryErr = null;
  let lastErr = null;
  let triedAny = false;
  let soonestOpenUntil = null;

  for (let i = 0; i < pipeline.length; i++) {
    const name = pipeline[i];
    if (isCursorBackfill && (name === 'syndication_tl' || name === 'rss')) {
      // Only FxTwitter-compatible endpoints support cursor pagination safely
      continue;
    }
    if (name === 'syndication_tl' && accountStatus === 'protected') {
      // Avoid polluting protected-account status with Syndication 429 noise on 24h re-checks
      continue;
    }
    if (db) {
      const circuit = await getProviderCircuitState(db, name);
      if (circuit.state === 'open') {
        if (circuit.openUntil && (!soonestOpenUntil || circuit.openUntil < soonestOpenUntil)) {
          soonestOpenUntil = circuit.openUntil;
        }
        continue;
      }
    }
    triedAny = true;

    const hasNextProvider = pipeline
      .slice(i + 1)
      .some((nextName) => !(nextName === 'syndication_tl' && accountStatus === 'protected') && !(isCursorBackfill && (nextName === 'syndication_tl' || nextName === 'rss')));
    const perProviderAttempts = singleAccountInteractive
      ? 2
      : interactive
        ? 1
        : hasMultiple && hasNextProvider
          ? 2
          : 3;
    const t0 = Date.now();

    try {
      let res;
      if (name === 'fxtwitter') {
        res = await fetchUserMediaWithCursor(username, {
          baseUrls: getFxBaseUrls(env),
          xUserId,
          includeReposts,
          includeQuoteMedia,
          provider: 'fxtwitter',
          maxPages,
          stopBeforeId,
          startCursor,
          autoExpandPages,
          allowedTypes,
          fetchImpl,
          maxAttempts: perProviderAttempts,
          timeoutMs: fxTimeoutMs,
          recentlySucceeded,
          consecutiveErrors,
          ...(effBaseDelayMs !== undefined ? { baseDelayMs: effBaseDelayMs } : {}),
        });
      } else if (name === 'fxembed_mirror') {
        res = await fetchUserMediaWithCursor(username, {
          baseUrls: mirrorUrls,
          xUserId,
          includeReposts,
          includeQuoteMedia,
          provider: 'fxembed_mirror',
          maxPages,
          stopBeforeId,
          startCursor,
          autoExpandPages,
          allowedTypes,
          fetchImpl,
          maxAttempts: perProviderAttempts,
          timeoutMs: fxTimeoutMs,
          recentlySucceeded,
          consecutiveErrors,
          ...(effBaseDelayMs !== undefined ? { baseDelayMs: effBaseDelayMs } : {}),
        });
      } else if (name === 'syndication_tl') {
        res = await fetchSyndicationTimeline(username, {
          allowedTypes,
          includeQuoteMedia,
          fetchImpl,
          timeoutMs: syndTimeoutMs,
        });
      } else if (name === 'rss') {
        res = await fetchRssTimeline(username, rssTemplates, {
          fetchImpl,
          maxHydrate: maxRssHydrate,
          stopBeforeId,
          seenCheckFn,
          hydrateFn: (u, tid) =>
            fetchSingleTweetDetailed(u, tid, db, env, {
              allowedTypes,
              includeQuoteMedia,
              fetchImpl,
              dryRun,
            }),
        });
      }

      const latencyMs = Math.max(0, Date.now() - t0);
      if (db && !dryRun) {
        await recordProviderCircuitSuccess(db, name);
      }
      await safeRecordProviderMetric(db, dryRun, name, {
        ok: true,
        empty200: Boolean(res?.isEmpty200),
        latencyMs,
      });
      return res;
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      const latencyMs = Math.max(0, Date.now() - t0);
      const isEmptyGuard = err?.errorCode === ErrorCodes.SYND_EMPTY_TIMELINE;
      const isSyndNoise = isEmptyGuard || err?.errorCode === ErrorCodes.SYND_429;
      const badSchema = isBadSchemaError(err);

      if (name === 'fxtwitter' && !primaryErr) primaryErr = err;
      if (isSyndNoise && primaryErr) {
        primaryErr.fallbackErrorCode = err.errorCode;
        lastErr = primaryErr;
      } else {
        lastErr = err;
      }

      if (
        db &&
        !dryRun &&
        !isEmptyGuard &&
        err?.errorCode !== ErrorCodes.FX_404_TRANSIENT &&
        (isFailoverEligible(err) ||
          err?.errorCode === ErrorCodes.SYND_403 ||
          err?.errorCode === ErrorCodes.RSS_PARSE_ERROR)
      ) {
        await recordProviderCircuitFailure(db, name, { ...getProviderCircuitPolicy(env, name), runId });
      }
      await safeRecordProviderMetric(db, dryRun, name, {
        ok: false,
        empty200: isEmptyGuard,
        badSchema,
        latencyMs,
        errorCode: err?.errorCode || 'FETCH_ERROR',
      });

      if (hasNextProvider && (isFailoverEligible(err) || name === 'syndication_tl')) {
        console.warn(`@${username} timeline failed on ${name} (${err.message}), trying next fallback provider`);
        continue;
      }
      // Account-specific 404/suspended/protected from primary FxTwitter should not spam Syndication unless upstream failed.
      throw lastErr;
    }
  }

  if (!triedAny) {
    const waitStr = formatCircuitWait(soonestOpenUntil);
    const untilTag = soonestOpenUntil
      ? ` (reopens in ${waitStr}, at ${soonestOpenUntil.slice(11, 19)}Z — use /providers reset to force retry)`
      : '';
    const err = new Error(`All timeline providers are currently in open circuit state${untilTag}`);
    err.errorCode = ErrorCodes.CIRCUIT_OPEN;
    err.openUntil = soonestOpenUntil;
    throw err;
  }
  throw lastErr || new Error(`All providers failed for @${username}`);
}

export async function runProviderShadowDiff(
  username,
  db,
  env,
  {
    shadowProvider = null,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    includeQuoteMedia = false,
    fetchImpl = fetch,
    timeoutMs = 8000,
  } = {}
) {
  const cleanUser = String(username || '').trim().replace(/^@+/, '');
  const mirrorUrls = getFxMirrorUrls(env);
  const rssTemplates = getRssTemplates(env);

  let chosenShadow = String(shadowProvider || '').trim().toLowerCase();
  if (!chosenShadow) {
    if (mirrorUrls.length) chosenShadow = 'fxembed_mirror';
    else if (envBool(env, 'ENABLE_SYNDICATION_FALLBACK', true)) chosenShadow = 'syndication_tl';
    else if (rssTemplates.length) chosenShadow = 'rss';
    else chosenShadow = 'syndication_tl';
  }

  const runSide = async (providerName) => {
    const t0 = Date.now();
    let res;
    if (providerName === 'fxtwitter') {
      res = await fetchUserMediaWithCursor(cleanUser, {
        baseUrls: getFxBaseUrls(env),
        includeQuoteMedia,
        provider: 'fxtwitter',
        maxPages: 1,
        allowedTypes,
        fetchImpl,
        maxAttempts: 1,
        timeoutMs,
      });
    } else if (providerName === 'fxembed_mirror') {
      if (!mirrorUrls.length) {
        const err = new Error('FXEMBED_MIRROR_URLS is not configured');
        err.errorCode = 'NOT_CONFIGURED';
        throw err;
      }
      res = await fetchUserMediaWithCursor(cleanUser, {
        baseUrls: mirrorUrls,
        includeQuoteMedia,
        provider: 'fxembed_mirror',
        maxPages: 1,
        allowedTypes,
        fetchImpl,
        maxAttempts: 1,
        timeoutMs,
      });
    } else if (providerName === 'syndication_tl') {
      res = await fetchSyndicationTimeline(cleanUser, {
        allowedTypes,
        includeQuoteMedia,
        fetchImpl,
        timeoutMs,
      });
    } else if (providerName === 'rss') {
      if (!rssTemplates.length) {
        const err = new Error('RSS_FALLBACK_URL_TEMPLATES is not configured');
        err.errorCode = 'NOT_CONFIGURED';
        throw err;
      }
      res = await fetchRssTimeline(cleanUser, rssTemplates, {
        fetchImpl,
        timeoutMs,
        maxHydrate: 5,
        hydrateFn: (u, tid) =>
          fetchSingleTweetDetailed(u, tid, db, env, {
            allowedTypes,
            includeQuoteMedia,
            fetchImpl,
            dryRun: true,
          }),
      });
    } else {
      const err = new Error(`Unsupported shadow provider: ${providerName}`);
      err.errorCode = 'UNSUPPORTED_PROVIDER';
      throw err;
    }
    const ids = (res?.tweets || []).map((t) => String(t.tweetId));
    return {
      ok: true,
      provider: providerName,
      ids,
      count: ids.length,
      latencyMs: Math.max(0, Date.now() - t0),
      errorCode: null,
      error: null,
    };
  };

  // Run both sides concurrently in strict dry-run mode (no DB writes, no Telegram sends, no CB changes).
  const [primarySettled, shadowSettled] = await Promise.allSettled([
    runSide('fxtwitter'),
    runSide(chosenShadow),
  ]);

  const toResult = (settled, providerName) => {
    if (settled.status === 'fulfilled') return settled.value;
    const err = settled.reason;
    return {
      ok: false,
      provider: providerName,
      ids: [],
      count: 0,
      latencyMs: null,
      errorCode: err?.errorCode || (err?.isTimeout ? ErrorCodes.FX_TIMEOUT : 'SHADOW_ERROR'),
      error: String(err?.message || err || 'Unknown error').slice(0, 200),
    };
  };

  const primary = toResult(primarySettled, 'fxtwitter');
  const shadow = toResult(shadowSettled, chosenShadow);
  const primarySet = new Set(primary.ids);
  const shadowSet = new Set(shadow.ids);
  const matched = primary.ids.filter((id) => shadowSet.has(id));
  const missingInShadow = primary.ids.filter((id) => !shadowSet.has(id));
  const missingInPrimary = shadow.ids.filter((id) => !primarySet.has(id));

  return {
    username: cleanUser,
    primary,
    shadow,
    matchedCount: matched.length,
    missingInShadow,
    missingInPrimary,
  };
}
