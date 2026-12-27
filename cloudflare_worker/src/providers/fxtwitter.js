import { ErrorCodes, computeBackoffMs, fetchWithTimeout, parseRetryAfterSeconds, sleep } from '../retry.js';
import { normalizeAllowedBaseUrl } from '../utils/url.js';
import {
  attachVoiceOrTextItems,
  buildNormalizedTweet,
  detectNativeMediaPresence,
  isNewerId,
  normalizeMediaItem,
  normalizePhotoUrl,
  tweetIdBigInt,
  videoCandidates,
} from './contract.js';

export { isNewerId, normalizePhotoUrl, tweetIdBigInt, videoCandidates };

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const DEFAULT_BASE_URL = 'https://api.fxtwitter.com';
const MAX_INLINE_RETRY_AFTER_SEC = 10;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isEndpointMissing404Message(message) {
  const msg = String(message || '').trim().toLowerCase();
  if (!msg) return false;
  return (
    msg.includes('cannot get') ||
    msg.includes('route not found') ||
    msg.includes('endpoint not found') ||
    msg.includes('no route') ||
    msg.includes('<html') ||
    msg.includes('<!doctype')
  );
}

function parseJsonObjectText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function getFxBaseUrls(env) {
  const multi = String(env?.FXTWITTER_BASE_URLS || '')
    .split(',')
    .map((s) => normalizeAllowedBaseUrl(s, { allowLocalHttp: true }))
    .filter(Boolean);
  if (multi.length) return multi;
  const single = normalizeAllowedBaseUrl(env?.FXTWITTER_BASE_URL || DEFAULT_BASE_URL, { allowLocalHttp: true });
  return [single || DEFAULT_BASE_URL];
}

export function getFxMirrorUrls(env) {
  return String(env?.FXEMBED_MIRROR_URLS || '')
    .split(',')
    .map((s) => normalizeAllowedBaseUrl(s, { allowLocalHttp: true }))
    .filter(Boolean);
}

function extractFxMediaItems(mediaObj, allowedTypes, isQuoteMedia = false) {
  if (!mediaObj || typeof mediaObj !== 'object') return [];
  const rawItems =
    Array.isArray(mediaObj.all) && mediaObj.all.length
      ? mediaObj.all
      : [...(mediaObj.photos || []), ...(mediaObj.videos || [])];
  const out = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const norm = normalizeMediaItem(
      {
        id: item?.id ?? (isQuoteMedia ? `q${i}` : i),
        type: item?.type,
        url: item?.url,
        thumbnail_url: item?.thumbnail_url,
        width: item?.width,
        height: item?.height,
        duration: item?.duration,
        altText: item?.altText || item?.alt_text,
        formats: item?.formats,
      },
      i,
      allowedTypes,
      isQuoteMedia
    );
    if (norm) out.push(norm);
  }
  return out;
}

export function parseFxTwitterStatus(
  raw,
  monitoredUsername,
  allowedTypes = new Set(['photo', 'video', 'gif']),
  { includeQuoteMedia = false, provider = 'fxtwitter', isPinned = false } = {}
) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.id || '').trim();
  if (!tweetId) return null;

  const hasAnyNativeMedia =
    detectNativeMediaPresence(raw) || Boolean(includeQuoteMedia && raw.quote && detectNativeMediaPresence(raw.quote));
  let media = extractFxMediaItems(raw.media, allowedTypes, false);
  if (includeQuoteMedia && raw.quote?.media) {
    const existingIds = new Set(media.map((m) => m.mediaId));
    for (const qm of extractFxMediaItems(raw.quote.media, allowedTypes, true)) {
      if (!existingIds.has(qm.mediaId)) {
        existingIds.add(qm.mediaId);
        media.push(qm);
      }
    }
  }

  const authorUsername = String(raw.author?.screen_name || '').trim() || monitoredUsername;
  const authorId = raw.author?.id ? String(raw.author.id).trim() : null;
  const isRepost = Boolean(raw.reposted_by);
  const isReply = Boolean(raw.replying_to || raw.in_reply_to_status_id || raw.in_reply_to_screen_name);
  const pinned = Boolean(isPinned || raw.pinned || raw.is_pinned);
  const isSensitive = Boolean(raw.possibly_sensitive);
  const text = String(raw.text || raw.raw_text?.text || '');
  const url = String(raw.url || `https://x.com/${authorUsername}/status/${tweetId}`);

  media = attachVoiceOrTextItems({ media, raw, tweetUrl: url, text, allowedTypes, hasAnyNativeMedia });
  if (!media.length) return null;

  return buildNormalizedTweet({
    tweetId,
    username: monitoredUsername,
    authorUsername,
    authorId,
    text,
    url,
    createdTimestamp: Number(raw.created_timestamp) || 0,
    isRepost,
    isReply,
    isPinned: pinned,
    isSensitive,
    provider,
    media,
  });
}

function classifyHttpError(status, message, url) {
  const msg = String(message || '').toLowerCase();
  const err = new Error(message || `HTTP ${status} on ${url}`);
  err.status = status;
  if (status === 429) {
    err.errorCode = ErrorCodes.FX_429_RATE_LIMIT;
  } else if (status === 403) {
    if (msg.includes('suspend')) {
      err.errorCode = ErrorCodes.FX_403_SUSPENDED;
      err.confirmedAccountBlock = true;
      err.noRetry = true;
    } else if (msg.includes('protect') || msg.includes('private')) {
      err.errorCode = ErrorCodes.FX_403_PROTECTED;
      err.confirmedAccountBlock = true;
      err.noRetry = true;
    } else {
      err.errorCode = ErrorCodes.FX_403_TRANSIENT;
    }
  } else if (status === 404) {
    err.errorCode = msg.includes('suspend') ? ErrorCodes.FX_403_SUSPENDED : ErrorCodes.FX_404_NOT_FOUND;
  } else if (status >= 500) {
    err.errorCode = ErrorCodes.FX_5XX;
  } else {
    err.errorCode = `FX_${status}`;
    err.noRetry = true;
  }
  return err;
}

async function getJsonWithRetry(
  url,
  fetchImpl = fetch,
  maxAttempts = 3,
  { retryOn404 = true, forceNoCache = false, baseDelayMs = 400, timeoutMs = 15000, onRetryableError = null } = {}
) {
  let lastError = null;
  let transient403Retries = 0;
  let allowedAttempts = Math.max(1, maxAttempts);
  for (let attempt = 0; attempt < allowedAttempts; attempt++) {
    let customWaitMs = null;
    try {
      const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
      if (forceNoCache || attempt > 0) headers['Cache-Control'] = 'no-cache';
      const res = await fetchWithTimeout(url, { headers }, { timeoutMs, fetchImpl });

      if (res.status === 429) {
        const retryAfter = parseRetryAfterSeconds(res.headers.get('Retry-After'));
        const err = classifyHttpError(429, `HTTP 429 on ${url}`, url);
        if (retryAfter !== null) err.retryAfter = retryAfter;
        if (retryAfter !== null && retryAfter > MAX_INLINE_RETRY_AFTER_SEC) {
          err.noRetry = true;
          throw err;
        }
        customWaitMs = retryAfter !== null ? (retryAfter + 0.5) * 1000 : null;
        lastError = err;
      } else if (res.status >= 500) {
        lastError = classifyHttpError(res.status, `HTTP ${res.status} on ${url}`, url);
      } else if (res.status === 404 && retryOn404) {
        lastError = classifyHttpError(404, `HTTP 404 on ${url}`, url);
        lastError.errorCode = attempt + 1 < allowedAttempts ? ErrorCodes.FX_404_TRANSIENT : ErrorCodes.FX_404_NOT_FOUND;
      } else if (res.status === 404 && !retryOn404) {
        const rawText = await res.text();
        const parsed = parseJsonObjectText(rawText);
        const bodyMsg = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
        const isSuspendedReason = String(parsed?.reason || '').trim().toLowerCase() === 'suspended';
        if (!parsed || (parsed.code !== 404 && !bodyMsg && !isSuspendedReason) || (bodyMsg && isEndpointMissing404Message(bodyMsg))) {
          const err = new Error(bodyMsg || `Upstream endpoint HTTP 404 on ${url}`);
          err.status = 404;
          err.errorCode = ErrorCodes.UPSTREAM_404_ENDPOINT;
          err.noRetry = true;
          throw err;
        }
        const err = classifyHttpError(404, bodyMsg || (isSuspendedReason ? 'User is suspended' : `HTTP 404 on ${url}`), url);
        if (isSuspendedReason) {
          err.errorCode = ErrorCodes.FX_403_SUSPENDED;
          err.confirmedAccountBlock = true;
        }
        err.confirmedNotFound = err.errorCode === ErrorCodes.FX_404_NOT_FOUND;
        err.noRetry = true;
        throw err;
      } else if (res.status >= 400) {
        let bodyMsg = '';
        try {
          const parsed = await res.json();
          bodyMsg = parsed?.message || '';
        } catch {
          // ignore
        }
        const err = classifyHttpError(res.status, bodyMsg || `HTTP ${res.status} on ${url}`, url);
        if (err.errorCode === ErrorCodes.FX_403_TRANSIENT) {
          if (transient403Retries < 1) {
            transient403Retries++;
            if (attempt + 1 >= allowedAttempts) allowedAttempts = attempt + 2;
            customWaitMs = baseDelayMs > 0 ? 1200 + Math.floor(Math.random() * 1000) : 0;
            lastError = err;
          } else {
            err.noRetry = true;
            throw err;
          }
        } else {
          err.noRetry = true;
          throw err;
        }
      } else {
        let data;
        try {
          data = await res.json();
        } catch (jsonErr) {
          const err = new Error(`Invalid JSON from ${url}: ${jsonErr.message}`);
          err.errorCode = ErrorCodes.FX_BAD_JSON;
          err.status = 200;
          lastError = err;
          data = null;
        }
        if (data !== null && !isPlainObject(data)) {
          const err = new Error(`Unexpected non-object JSON payload from ${url}`);
          err.errorCode = ErrorCodes.FX_BAD_SCHEMA;
          err.status = 200;
          lastError = err;
          data = null;
        }
        if (data !== null) {
          if (data?.code && data.code !== 200) {
            const isSuspendedReason = String(data?.reason || '').trim().toLowerCase() === 'suspended';
            const err = classifyHttpError(
              data.code,
              data.message || (isSuspendedReason ? 'User is suspended' : `API code ${data.code}`),
              url
            );
            if (data.code === 404 && isSuspendedReason) {
              err.errorCode = ErrorCodes.FX_403_SUSPENDED;
              err.confirmedAccountBlock = true;
              err.noRetry = true;
              throw err;
            }
            if (data.code === 404 && !retryOn404) {
              const msg = typeof data.message === 'string' ? data.message.trim() : '';
              if (!isSuspendedReason && msg && isEndpointMissing404Message(msg)) {
                err.errorCode = ErrorCodes.UPSTREAM_404_ENDPOINT;
              } else {
                err.confirmedNotFound = err.errorCode === ErrorCodes.FX_404_NOT_FOUND;
              }
              err.noRetry = true;
              throw err;
            }
            if (data.code === 404 && retryOn404 && !err.confirmedAccountBlock) {
              err.errorCode =
                attempt + 1 < maxAttempts ? ErrorCodes.FX_404_TRANSIENT : ErrorCodes.FX_404_NOT_FOUND;
            }
            if (data.code >= 400 && data.code < 500 && data.code !== 404 && data.code !== 429) {
              err.noRetry = true;
              throw err;
            }
            lastError = err;
          } else {
            return data;
          }
        }
      }
    } catch (err) {
      if (err?.noRetry || err?.isBudgetExceeded) throw err;
      if (!err.errorCode) {
        err.errorCode = err?.isTimeout ? ErrorCodes.FX_TIMEOUT : ErrorCodes.FX_NETWORK;
      }
      lastError = err;
    }

    if (attempt + 1 < allowedAttempts) {
      if (attempt === 0 && typeof onRetryableError === 'function' && lastError) {
        await onRetryableError(lastError);
      }
      if (customWaitMs !== null) {
        if (customWaitMs > 0) await sleep(customWaitMs);
      } else if (baseDelayMs > 0) {
        const waitMs = computeBackoffMs(attempt, { baseDelayMs });
        await sleep(waitMs);
      }
    }
  }
  throw lastError || new Error(`Failed fetching ${url}`);
}

export function isFailoverEligible(err) {
  if (!err || err.isBudgetExceeded) return false;
  return (
    err.errorCode === ErrorCodes.FX_5XX ||
    err.errorCode === ErrorCodes.FX_403_TRANSIENT ||
    err.errorCode === ErrorCodes.FX_404_TRANSIENT ||
    err.errorCode === ErrorCodes.FX_TIMEOUT ||
    err.errorCode === ErrorCodes.FX_NETWORK ||
    err.errorCode === ErrorCodes.FX_429_RATE_LIMIT ||
    err.errorCode === ErrorCodes.FX_BAD_JSON ||
    err.errorCode === ErrorCodes.FX_BAD_SCHEMA ||
    err.errorCode === ErrorCodes.UPSTREAM_404_ENDPOINT ||
    err.errorCode === ErrorCodes.VX_5XX ||
    err.errorCode === ErrorCodes.VX_BAD_JSON ||
    err.errorCode === ErrorCodes.SYND_429 ||
    err.errorCode === ErrorCodes.SYND_BOT_WALL ||
    err.errorCode === ErrorCodes.SYND_BAD_JSON ||
    err.errorCode === ErrorCodes.RSS_PARSE_ERROR ||
    err.errorCode === ErrorCodes.RSS_BAD_XML ||
    err.status >= 500 ||
    err.status === 429
  );
}

async function probeV2ProfileStatus(upstream, handleOrId, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const url = `${upstream}/2/profile/${encodeURIComponent(handleOrId)}`;
  try {
    const data = await getJsonWithRetry(url, fetchImpl, 1, {
      retryOn404: false,
      baseDelayMs: 0,
      timeoutMs,
    });
    if (data?.user?.protected === true) {
      return { status: 'protected', user: data.user };
    }
    if (data?.user) {
      return { status: 'public', user: data.user };
    }
    return null;
  } catch (err) {
    if (err?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
      return { status: 'suspended', message: err.message };
    }
    if (err?.errorCode === ErrorCodes.FX_403_PROTECTED) {
      return { status: 'protected', message: err.message };
    }
    return null;
  }
}

function makeConfirmedBlockError(status, message) {
  const err = new Error(message);
  err.status = 403;
  err.errorCode = status === 'suspended' ? ErrorCodes.FX_403_SUSPENDED : ErrorCodes.FX_403_PROTECTED;
  err.noRetry = true;
  err.confirmedAccountBlock = true;
  return err;
}

async function probeV2About(
  upstream,
  cleanHandle,
  { fetchImpl = fetch, baseDelayMs = 0, timeoutMs = 5000 } = {}
) {
  const aboutUrl = `${upstream}/2/profile/${encodeURIComponent(cleanHandle)}/about`;
  const data = await getJsonWithRetry(aboutUrl, fetchImpl, 1, {
    retryOn404: false,
    baseDelayMs,
    timeoutMs: Math.min(5000, timeoutMs),
  });
  if (isPlainObject(data?.about_account) && Object.keys(data.about_account).length > 0) {
    return {
      status: 'ok',
      user: { screen_name: cleanHandle, id: null, protected: false },
      verifiedVia: 'about',
      errorCode: null,
      message: '',
    };
  }
  return null;
}

async function fetchEndpointWithCursor(
  baseUrl,
  handleOrId,
  monitoredUsername,
  kind,
  {
    maxPages = 1,
    stopBeforeId = null,
    startCursor = null,
    autoExpandPages = false,
    allowedTypes,
    includeQuoteMedia = false,
    provider = 'fxtwitter',
    fetchImpl,
    maxAttempts = 3,
    baseDelayMs = 400,
    timeoutMs = 15000,
    onRetryableError = null,
  }
) {
  let cursor = startCursor || null;
  let lastNextCursor = null;
  const seen = new Set();
  const collected = [];
  let pagesLimit = Math.max(1, maxPages);
  let pagesFetched = 0;
  let page0Empty = false;

  for (let page = 0; page < pagesLimit; page++) {
    let url = `${baseUrl}/2/profile/${encodeURIComponent(handleOrId)}/${kind}`;
    if (cursor) url += `?cursor=${encodeURIComponent(cursor)}`;

    const data = await getJsonWithRetry(url, fetchImpl, maxAttempts, {
      retryOn404: true,
      baseDelayMs,
      timeoutMs,
      onRetryableError: page === 0 ? onRetryableError : null,
    });
    pagesFetched++;

    if (!isPlainObject(data) || !Array.isArray(data.results)) {
      const err = new Error(`Malformed FxTwitter timeline schema (missing results array) from ${url}`);
      err.status = 200;
      err.errorCode = ErrorCodes.FX_BAD_SCHEMA;
      throw err;
    }
    const results = data.results;
    if (!results.length) {
      lastNextCursor = null;
      if (page === 0) page0Empty = true;
      break;
    }

    // Pinned tweet guard (#7): on page 0 (without cursor), if the first entry is older than the second, treat it as pinned.
    const likelyPinnedFirst =
      page === 0 &&
      !startCursor &&
      results.length >= 2 &&
      !results[0]?.reposted_by &&
      !results[1]?.reposted_by &&
      results[0]?.id &&
      results[1]?.id &&
      tweetIdBigInt(results[0].id) < tweetIdBigInt(results[1].id);

    let olderNonPinnedNonRepostCount = 0;
    let nonPinnedNonRepostCount = 0;

    for (let i = 0; i < results.length; i++) {
      const raw = results[i];
      if (!raw || typeof raw !== 'object') continue;
      const isPinned = Boolean(raw.pinned || raw.is_pinned || (i === 0 && likelyPinnedFirst));

      if (raw.id && !raw.reposted_by && !isPinned) {
        nonPinnedNonRepostCount++;
        if (stopBeforeId && !isNewerId(String(raw.id), stopBeforeId)) {
          olderNonPinnedNonRepostCount++;
        }
      }
      const tweet = parseFxTwitterStatus(raw, monitoredUsername, allowedTypes, {
        includeQuoteMedia,
        provider,
        isPinned,
      });
      if (tweet && !seen.has(tweet.tweetId)) {
        seen.add(tweet.tweetId);
        collected.push(tweet);
      }
    }

    const nextCursor = data?.cursor?.bottom ? String(data.cursor.bottom) : null;
    lastNextCursor = nextCursor && nextCursor !== cursor ? nextCursor : null;

    // Only stop pagination once we see real (non-pinned) non-repost tweets older than stopBeforeId.
    const hitBookmark =
      stopBeforeId &&
      nonPinnedNonRepostCount > 0 &&
      (olderNonPinnedNonRepostCount >= 2 || olderNonPinnedNonRepostCount === nonPinnedNonRepostCount);
    if (hitBookmark) {
      break;
    }

    if (
      autoExpandPages &&
      stopBeforeId &&
      page + 1 >= pagesLimit &&
      pagesLimit < 3 &&
      lastNextCursor
    ) {
      pagesLimit = Math.min(3, pagesLimit + 1);
    }

    if (!lastNextCursor) break;
    cursor = lastNextCursor;
  }

  collected.sort((a, b) => (tweetIdBigInt(b.tweetId) > tweetIdBigInt(a.tweetId) ? 1 : -1));
  return { tweets: collected, nextCursor: lastNextCursor, pagesFetched, baseUrl, provider, isEmpty200: page0Empty };
}

export async function fetchUserMediaWithCursor(username, options = {}) {
  const {
    baseUrl = DEFAULT_BASE_URL,
    baseUrls = null,
    xUserId = null,
    includeReposts = false,
    includeQuoteMedia = false,
    provider = 'fxtwitter',
    maxPages = 1,
    stopBeforeId = null,
    startCursor = null,
    autoExpandPages = false,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    maxAttempts = 3,
    baseDelayMs = 400,
    timeoutMs = 15000,
    recentlySucceeded = false,
    consecutiveErrors = 0,
  } = options;

  const upstreams =
    Array.isArray(baseUrls) && baseUrls.length
      ? baseUrls.map((u) => String(u).replace(/\/+$/, ''))
      : [String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')];

  const attemptTarget = async (upstream, handleOrId, onRetryableError = null, { overrideMaxAttempts = null } = {}) => {
    const effAttempts = overrideMaxAttempts !== null ? overrideMaxAttempts : maxAttempts;
    const needsStatuses =
      includeReposts || Boolean(allowedTypes?.has('text')) || Boolean(allowedTypes?.has('voice'));
    if (needsStatuses) {
      try {
        return await fetchEndpointWithCursor(upstream, handleOrId, username, 'statuses', {
          maxPages,
          stopBeforeId,
          startCursor,
          autoExpandPages,
          allowedTypes,
          includeQuoteMedia,
          provider,
          fetchImpl,
          maxAttempts: effAttempts,
          baseDelayMs,
          timeoutMs,
          onRetryableError,
        });
      } catch (err) {
        if (err?.isBudgetExceeded || err?.confirmedAccountBlock) throw err;
        console.warn(`@${username} /statuses failed on ${upstream} (${err.message}), falling back to /media`);
      }
    }
    return fetchEndpointWithCursor(upstream, handleOrId, username, 'media', {
      maxPages,
      stopBeforeId,
      startCursor,
      autoExpandPages,
      allowedTypes,
      includeQuoteMedia,
      provider,
      fetchImpl,
      maxAttempts: effAttempts,
      baseDelayMs,
      timeoutMs,
      onRetryableError,
    });
  };

  let lastErr = null;
  const numericUserId =
    xUserId && /^\d+$/.test(String(xUserId).trim()) && !/^id:/i.test(String(username))
      ? String(xUserId).trim()
      : null;

  for (let idx = 0; idx < upstreams.length; idx++) {
    const upstream = upstreams[idx];
    let profileProbeResult = undefined;
    const probeOnce = async () => {
      if (profileProbeResult !== undefined) return profileProbeResult;
      profileProbeResult = await probeV2ProfileStatus(upstream, username, {
        fetchImpl,
        timeoutMs: Math.min(8000, timeoutMs),
      });
      return profileProbeResult;
    };
    const maybeThrowConfirmedBlock = (probe) => {
      if (probe?.status === 'protected') {
        throw makeConfirmedBlockError('protected', 'Account is protected/private (verified via profile)');
      }
      if (probe?.status === 'suspended') {
        throw makeConfirmedBlockError('suspended', probe.message || 'Account is suspended (verified via profile)');
      }
    };
    const onRetryableError = async (err) => {
      if (err?.status === 404 || (err?.status === 500 && idx + 1 >= upstreams.length)) {
        maybeThrowConfirmedBlock(await probeOnce());
      }
    };

    const crossVerifyAboutOn404 = async (targetErr) => {
      try {
        const about = await probeV2About(upstream, username, {
          fetchImpl,
          baseDelayMs: 0,
          timeoutMs: Math.min(5000, timeoutMs),
        });
        if (about?.status === 'ok') {
          targetErr.errorCode = ErrorCodes.FX_404_TRANSIENT;
          targetErr.verifiedViaAbout = true;
        }
      } catch (aboutErr) {
        if (aboutErr?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
          throw makeConfirmedBlockError('suspended', aboutErr.message || 'Account is suspended (verified via /about)');
        }
        if (aboutErr?.errorCode === ErrorCodes.FX_403_PROTECTED) {
          throw makeConfirmedBlockError('protected', aboutErr.message || 'Account is protected/private (verified via /about)');
        }
        if (isFailoverEligible(aboutErr) && aboutErr.errorCode !== ErrorCodes.UPSTREAM_404_ENDPOINT) {
          targetErr.errorCode = ErrorCodes.FX_404_TRANSIENT;
        }
      }
    };

    // Prefer id:{xUserId} first to bypass flaky UserByScreenName GraphQL lookup.
    // Fast-fallback on 400/404/500 (single attempt) without falling back on confirmed blocks or budget errors.
    let triedIdFirst = false;
    if (numericUserId) {
      triedIdFirst = true;
      try {
        return await attemptTarget(upstream, `id:${numericUserId}`, null, { overrideMaxAttempts: 1 });
      } catch (idErr) {
        if (idErr?.confirmedAccountBlock || idErr?.isBudgetExceeded) throw idErr;
        if (idErr?.status === 404 || (idErr?.status === 500 && idx + 1 >= upstreams.length)) {
          maybeThrowConfirmedBlock(await probeOnce());
        }
      }
    }

    try {
      return await attemptTarget(upstream, username, onRetryableError);
    } catch (err) {
      if (err?.confirmedAccountBlock || err?.isBudgetExceeded) throw err;
      lastErr = err;
      // Verify protected/suspended before handle-rename recovery (#3) so blocked accounts fail fast
      if (err?.status === 404 || err?.errorCode === ErrorCodes.FX_404_NOT_FOUND) {
        maybeThrowConfirmedBlock(await probeOnce());
      }
      // Handle-rename recovery (#3): only retry id:{xUserId} if we didn't already try it first
      if (
        !triedIdFirst &&
        (err?.status === 404 || err?.errorCode === ErrorCodes.FX_404_NOT_FOUND) &&
        xUserId &&
        !/^id:/i.test(String(username))
      ) {
        try {
          const recovered = await attemptTarget(upstream, `id:${String(xUserId).trim()}`);
          recovered.recoveredByUserId = true;
          return recovered;
        } catch (idErr) {
          if (idErr?.confirmedAccountBlock || idErr?.isBudgetExceeded) throw idErr;
          lastErr = idErr;
        }
      }
      // Cross-verify via /2/profile/{username}/about on exhausted 404 to detect false-404s
      if (lastErr?.status === 404 || lastErr?.errorCode === ErrorCodes.FX_404_NOT_FOUND) {
        await crossVerifyAboutOn404(lastErr);
      }
      if (lastErr?.errorCode === ErrorCodes.FX_403_TRANSIENT) {
        const skipProbe = Boolean(recentlySucceeded && Number(consecutiveErrors) < 2);
        if (!skipProbe) {
          const probe = await probeOnce();
          maybeThrowConfirmedBlock(probe);
          if (probe?.status === 'public') {
            lastErr.message = `Transient HTTP 403 on ${upstream}/2/profile/${username}/media (profile is public)`;
          }
        }
      }
      if (idx + 1 < upstreams.length && isFailoverEligible(lastErr)) {
        console.warn(`@${username} /media failed on ${upstream} (${lastErr.message}), trying fallback upstream`);
        continue;
      }
      if (lastErr?.status === 500) {
        maybeThrowConfirmedBlock(await probeOnce());
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error(`Unable to fetch media for @${username}`);
}

export async function fetchUserMedia(username, options = {}) {
  const res = await fetchUserMediaWithCursor(username, options);
  return res.tweets;
}

export async function fetchSingleStatusDetailed(
  username,
  tweetId,
  {
    baseUrl = DEFAULT_BASE_URL,
    baseUrls = null,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    includeQuoteMedia = false,
    provider = 'fxtwitter',
    fetchImpl = fetch,
    timeoutMs = 15000,
    baseDelayMs = 200,
    maxAttempts = 2,
  } = {}
) {
  const upstreams =
    Array.isArray(baseUrls) && baseUrls.length
      ? baseUrls.map((u) => String(u).replace(/\/+$/, ''))
      : [String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')];

  const safeUser = username || 'i';
  let lastErr = null;
  for (let idx = 0; idx < upstreams.length; idx++) {
    const upstream = upstreams[idx];
    const url = `${upstream}/${encodeURIComponent(safeUser)}/status/${encodeURIComponent(tweetId)}`;
    try {
      const data = await getJsonWithRetry(url, fetchImpl, maxAttempts, {
        retryOn404: false,
        baseDelayMs,
        timeoutMs,
      });
      if (!isPlainObject(data) || !isPlainObject(data.tweet)) {
        const err = new Error(`Malformed FxTwitter status schema (missing tweet object) from ${url}`);
        err.status = 200;
        err.errorCode = ErrorCodes.FX_BAD_SCHEMA;
        throw err;
      }
      const rawTweet = data.tweet;
      const rawId = String(rawTweet.id || '').trim();
      if (!rawId) {
        const err = new Error(`Malformed FxTwitter status schema (missing tweet id) from ${url}`);
        err.status = 200;
        err.errorCode = ErrorCodes.FX_BAD_SCHEMA;
        throw err;
      }
      const parsed = parseFxTwitterStatus(
        rawTweet,
        username || rawTweet?.author?.screen_name || 'i',
        allowedTypes,
        {
          includeQuoteMedia,
          provider,
        }
      );
      if (!parsed) return { status: 'no_media', tweet: null, provider };
      return { status: 'ok', tweet: parsed, provider };
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      if (
        (err?.errorCode === ErrorCodes.FX_404_NOT_FOUND && err?.confirmedNotFound) ||
        err?.errorCode === ErrorCodes.FX_403_PROTECTED ||
        err?.errorCode === ErrorCodes.FX_403_SUSPENDED
      ) {
        return { status: 'not_found', tweet: null, errorCode: err.errorCode, provider };
      }
      lastErr = err;
      if (idx + 1 < upstreams.length && isFailoverEligible(err)) continue;
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  return { status: 'not_found', tweet: null, provider };
}

export async function fetchSingleStatus(username, tweetId, options = {}) {
  try {
    const res = await fetchSingleStatusDetailed(username, tweetId, options);
    return res.tweet || null;
  } catch (err) {
    if (err?.isBudgetExceeded) throw err;
    return null;
  }
}

export async function lookupProfileDetailed(
  username,
  {
    baseUrl = DEFAULT_BASE_URL,
    baseUrls = null,
    fetchImpl = fetch,
    maxAttempts = 2,
    baseDelayMs = 300,
    timeoutMs = 7000,
  } = {}
) {
  const clean = String(username || '').trim().replace(/^@+/, '');
  if (!clean) {
    return { status: 'not_found', user: null, errorCode: ErrorCodes.FX_404_NOT_FOUND, message: 'Empty username' };
  }

  const upstreams =
    Array.isArray(baseUrls) && baseUrls.length
      ? baseUrls.map((u) => String(u).replace(/\/+$/, ''))
      : [String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')];

  const probeV1Profile = async (upstream) => {
    const profileUrl = `${upstream}/${encodeURIComponent(clean)}`;
    const data = await getJsonWithRetry(profileUrl, fetchImpl, 1, {
      retryOn404: false,
      baseDelayMs,
      timeoutMs: Math.min(5000, timeoutMs),
    });
    const user = data?.user || null;
    if (!user) return null;
    if (user.protected === true) {
      return {
        status: 'protected',
        user,
        errorCode: ErrorCodes.FX_403_PROTECTED,
        message: 'Account is protected/private',
      };
    }
    return { status: 'ok', user, errorCode: null, message: '' };
  };

  let lastErr = null;
  let lastTransientErr = null;
  let lastNotFoundErr = null;
  for (let idx = 0; idx < upstreams.length; idx++) {
    const upstream = upstreams[idx];
    const mediaUrl = `${upstream}/2/profile/${encodeURIComponent(clean)}/media`;
    try {
      const mediaData = await getJsonWithRetry(mediaUrl, fetchImpl, maxAttempts, {
        retryOn404: true,
        forceNoCache: false,
        baseDelayMs,
        timeoutMs,
      });
      if (!isPlainObject(mediaData) || !Array.isArray(mediaData.results)) {
        const schemaErr = new Error(`Malformed FxTwitter profile media schema (missing results array) from ${mediaUrl}`);
        schemaErr.status = 200;
        schemaErr.errorCode = ErrorCodes.FX_BAD_SCHEMA;
        throw schemaErr;
      }
      const results = mediaData.results;
      const picked = results.find((r) => r && !r.reposted_by && r.author) || results.find((r) => r && r.author);
      if (picked?.author) {
        return {
          status: 'ok',
          user: {
            screen_name: picked.author.screen_name ? String(picked.author.screen_name) : clean,
            id: picked.author.id ? String(picked.author.id) : null,
            protected: false,
          },
          errorCode: null,
          message: '',
        };
      }
      try {
        const v1 = await probeV1Profile(upstream);
        if (v1) return v1;
      } catch {
        // Ignore slow/flaky v1 failure when /media already returned 200 OK
      }
      return {
        status: 'ok',
        user: { screen_name: clean, id: null, protected: false },
        errorCode: null,
        message: '',
      };
    } catch (err) {
      lastErr = err;
      if (isFailoverEligible(err)) {
        lastTransientErr = err;
        if (idx + 1 < upstreams.length) continue;
      }
      if (err?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
        return { status: 'suspended', user: null, errorCode: err.errorCode, message: err.message };
      }
      if (err?.errorCode === ErrorCodes.FX_403_PROTECTED) {
        return { status: 'protected', user: null, errorCode: err.errorCode, message: err.message };
      }
      if (err?.status === 404 || err?.errorCode === ErrorCodes.FX_404_NOT_FOUND) {
        try {
          const v1 = await probeV1Profile(upstream);
          if (v1) return v1;
        } catch (v1Err) {
          if (v1Err?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
            return { status: 'suspended', user: null, errorCode: v1Err.errorCode, message: v1Err.message };
          }
          if (v1Err?.errorCode === ErrorCodes.FX_403_PROTECTED) {
            return { status: 'protected', user: null, errorCode: v1Err.errorCode, message: v1Err.message };
          }
          if (isFailoverEligible(v1Err)) {
            lastErr = v1Err;
            lastTransientErr = v1Err;
            if (idx + 1 < upstreams.length) continue;
            return {
              status: 'error',
              user: null,
              errorCode: v1Err.errorCode || ErrorCodes.FX_NETWORK,
              message: v1Err.message || 'Profile verification failed',
            };
          }
        }
        // FxEmbed's /media and v1 /{handle} share UserByScreenName GraphQL and return HTTP 404
        // ("User not found") when upstream GraphQL fails/throttles. Cross-verify via /2/profile/{handle}/about,
        // which uses an independent AboutAccountQuery (6h cache) and populates about_account for active users.
        try {
          const about = await probeV2About(upstream, clean, {
            fetchImpl,
            baseDelayMs,
            timeoutMs: Math.min(5000, timeoutMs),
          });
          if (about) return about;
        } catch (aboutErr) {
          if (aboutErr?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
            return { status: 'suspended', user: null, errorCode: aboutErr.errorCode, message: aboutErr.message };
          }
          if (aboutErr?.errorCode === ErrorCodes.FX_403_PROTECTED) {
            return { status: 'protected', user: null, errorCode: aboutErr.errorCode, message: aboutErr.message };
          }
          if (isFailoverEligible(aboutErr) && aboutErr.errorCode !== ErrorCodes.UPSTREAM_404_ENDPOINT) {
            lastErr = aboutErr;
            lastTransientErr = aboutErr;
            if (idx + 1 < upstreams.length) continue;
            return {
              status: 'error',
              user: null,
              errorCode: aboutErr.errorCode || ErrorCodes.FX_NETWORK,
              message: aboutErr.message || 'Profile verification failed',
            };
          }
        }
        lastNotFoundErr = err;
        if (idx + 1 < upstreams.length) continue;
        if (lastTransientErr) {
          return {
            status: 'error',
            user: null,
            errorCode: lastTransientErr.errorCode || ErrorCodes.FX_NETWORK,
            message: lastTransientErr.message || 'Profile verification failed',
          };
        }
        return { status: 'not_found', user: null, errorCode: ErrorCodes.FX_404_NOT_FOUND, message: err.message };
      }
      if (err?.errorCode === ErrorCodes.FX_403_TRANSIENT || err?.status === 500) {
        try {
          const v1 = await probeV1Profile(upstream);
          if (v1) return v1;
        } catch (v1Err) {
          if (v1Err?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
            return { status: 'suspended', user: null, errorCode: v1Err.errorCode, message: v1Err.message };
          }
          if (v1Err?.errorCode === ErrorCodes.FX_403_PROTECTED) {
            return { status: 'protected', user: null, errorCode: v1Err.errorCode, message: v1Err.message };
          }
        }
      }
      return {
        status: 'error',
        user: null,
        errorCode: err?.errorCode || ErrorCodes.FX_NETWORK,
        message: err?.message || 'Lookup failed',
      };
    }
  }
  if (!lastTransientErr && lastNotFoundErr) {
    return { status: 'not_found', user: null, errorCode: ErrorCodes.FX_404_NOT_FOUND, message: lastNotFoundErr.message };
  }
  const finalErr = lastTransientErr || lastErr;
  return {
    status: 'error',
    user: null,
    errorCode: finalErr?.errorCode || ErrorCodes.FX_NETWORK,
    message: finalErr?.message || 'Lookup failed',
  };
}

export async function fetchProfile(username, opts = {}) {
  const result = await lookupProfileDetailed(username, opts);
  if (result.status === 'ok' || result.status === 'protected') {
    return result.user;
  }
  if (result.status === 'not_found') {
    return null;
  }
  const err = new Error(result.message || `Profile lookup failed for @${username}`);
  err.errorCode = result.errorCode;
  throw err;
}

export async function probeMedia(url, fetchImpl = fetch, { timeoutMs = 10000 } = {}) {
  try {
    const head = await fetchWithTimeout(
      url,
      { method: 'HEAD', headers: { 'User-Agent': USER_AGENT } },
      { timeoutMs, fetchImpl }
    );
    if (head.status === 403 || head.status === 404 || head.status === 410) {
      return { ok: false, status: head.status, contentLength: 0, contentType: '', expired: true };
    }
    if (head.ok) {
      return {
        ok: true,
        status: head.status,
        contentLength: Number(head.headers.get('content-length') || 0),
        contentType: String(head.headers.get('content-type') || '').toLowerCase(),
        expired: false,
      };
    }
  } catch (err) {
    if (err?.isBudgetExceeded) throw err;
  }
  try {
    const range = await fetchWithTimeout(
      url,
      { headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-0' } },
      { timeoutMs, fetchImpl }
    );
    if (range.status === 403 || range.status === 404 || range.status === 410) {
      return { ok: false, status: range.status, contentLength: 0, contentType: '', expired: true };
    }
    const m = /\/(\d+)\s*$/.exec(range.headers.get('content-range') || '');
    const len = m ? Number(m[1]) : Number(range.headers.get('content-length') || 0);
    return {
      ok: range.ok,
      status: range.status,
      contentLength: len,
      contentType: String(range.headers.get('content-type') || '').toLowerCase(),
      expired: false,
    };
  } catch (err) {
    if (err?.isBudgetExceeded) throw err;
    return { ok: false, status: 0, contentLength: 0, contentType: '', expired: false };
  }
}

export async function probeContentLength(url, fetchImpl = fetch) {
  const info = await probeMedia(url, fetchImpl);
  return info.contentLength || 0;
}
