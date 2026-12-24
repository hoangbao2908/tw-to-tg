import { ErrorCodes } from '../retry.js';
import {
  getProviderCircuitState,
  recordProviderCircuitFailure,
  recordProviderCircuitSuccess,
} from '../storage.js';
import {
  fetchSingleStatus,
  fetchUserMediaWithCursor,
  getFxBaseUrls,
  getFxMirrorUrls,
  isFailoverEligible,
} from './fxtwitter.js';
import { fetchRssTimeline, getRssTemplates } from './rss.js';
import { fetchSyndicationStatus, fetchSyndicationTimeline } from './syndication.js';
import { fetchVxTwitterStatus } from './vxtwitter.js';

export const PROVIDER_NAMES = Object.freeze([
  'fxtwitter',
  'fxembed_mirror',
  'syndication_tl',
  'rss',
  'vxtwitter',
  'syndication_tweet',
]);

function envBool(env, key, defaultVal = true) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  return String(raw).trim().toLowerCase() !== 'false';
}

function getProviderCircuitPolicy(env, name) {
  const baseThreshold = Math.max(2, Number(env?.CIRCUIT_THRESHOLD) || 3);
  const baseCooldown = Math.max(60, Number(env?.CIRCUIT_COOLDOWN_SECONDS) || 600);
  if (name === 'syndication_tl') {
    return { threshold: 2, cooldownSeconds: Math.max(baseCooldown, 1800) };
  }
  if (name === 'syndication_tweet' || name === 'rss') {
    return { threshold: baseThreshold, cooldownSeconds: Math.max(baseCooldown, 900) };
  }
  return { threshold: baseThreshold, cooldownSeconds: baseCooldown };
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

  const out = {};
  for (const name of PROVIDER_NAMES) {
    const state = db ? await getProviderCircuitState(db, name) : { state: 'closed', failures: 0, openUntil: null };
    out[name] = {
      enabled: enabledMap[name],
      ...state,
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

export async function fetchSingleTweetWithFallback(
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

  for (const p of candidates) {
    if (db) {
      const circuit = await getProviderCircuitState(db, p.name);
      if (circuit.state === 'open') continue;
    }
    try {
      let tweet = null;
      if (p.name === 'fxtwitter') {
        const baseUrls = [...getFxBaseUrls(env), ...getFxMirrorUrls(env)];
        tweet = await fetchSingleStatus(username, tweetId, {
          baseUrls,
          allowedTypes,
          includeQuoteMedia,
          provider: 'fxtwitter',
          fetchImpl,
          maxAttempts: 1,
        });
      } else if (p.name === 'vxtwitter') {
        tweet = await fetchVxTwitterStatus(username, tweetId, {
          allowedTypes,
          fetchImpl,
        });
      } else if (p.name === 'syndication_tweet') {
        tweet = await fetchSyndicationStatus(tweetId, {
          username,
          allowedTypes,
          includeQuoteMedia,
          fetchImpl,
        });
      }

      if (db && !dryRun) {
        await recordProviderCircuitSuccess(db, p.name);
      }
      if (tweet) return tweet;
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      if (db && !dryRun && (isFailoverEligible(err) || err?.status === 403)) {
        await recordProviderCircuitFailure(db, p.name, getProviderCircuitPolicy(env, p.name));
      }
    }
  }
  return null;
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
  } = {}
) {
  const username = typeof accountOrUsername === 'string' ? accountOrUsername : accountOrUsername.username;
  const xUserId = typeof accountOrUsername === 'object' ? accountOrUsername.xUserId || null : null;

  const pipeline = getEnabledTimelineProviders(env);
  const mirrorUrls = getFxMirrorUrls(env);
  const rssTemplates = getRssTemplates(env);
  const hasMultiple = pipeline.length > 1;
  const isCursorBackfill = Boolean(startCursor);
  const fxTimeoutMs = interactive ? 10000 : 15000;
  const syndTimeoutMs = interactive ? 7000 : 12000;

  let primaryErr = null;
  let lastErr = null;
  let triedAny = false;

  for (let i = 0; i < pipeline.length; i++) {
    const name = pipeline[i];
    if (isCursorBackfill && (name === 'syndication_tl' || name === 'rss')) {
      // Only FxTwitter-compatible endpoints support cursor pagination safely
      continue;
    }
    if (db) {
      const circuit = await getProviderCircuitState(db, name);
      if (circuit.state === 'open') continue;
    }
    triedAny = true;

    const hasNextProvider = i + 1 < pipeline.length;
    const perProviderAttempts = interactive ? 1 : hasMultiple && hasNextProvider ? 2 : 3;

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
          seenCheckFn,
          hydrateFn: (u, tid) =>
            fetchSingleTweetWithFallback(u, tid, db, env, {
              allowedTypes,
              includeQuoteMedia,
              fetchImpl,
              dryRun,
            }),
        });
      }

      if (db && !dryRun) {
        await recordProviderCircuitSuccess(db, name);
      }
      return res;
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      if (name === 'fxtwitter' && !primaryErr) primaryErr = err;
      lastErr = err?.errorCode === ErrorCodes.SYND_EMPTY_TIMELINE && primaryErr ? primaryErr : err;
      if (
        db &&
        !dryRun &&
        (isFailoverEligible(err) || err?.errorCode === ErrorCodes.SYND_403 || err?.errorCode === ErrorCodes.RSS_PARSE_ERROR)
      ) {
        await recordProviderCircuitFailure(db, name, getProviderCircuitPolicy(env, name));
      }
      if (hasNextProvider && (isFailoverEligible(err) || name === 'syndication_tl')) {
        console.warn(`@${username} timeline failed on ${name} (${err.message}), trying next fallback provider`);
        continue;
      }
      // Account-specific 404/suspended/protected from primary FxTwitter should not spam Syndication unless upstream failed.
      throw lastErr;
    }
  }

  if (!triedAny) {
    const err = new Error('All timeline providers are currently in open circuit state');
    err.errorCode = ErrorCodes.CIRCUIT_OPEN;
    throw err;
  }
  throw lastErr || new Error(`All providers failed for @${username}`);
}
