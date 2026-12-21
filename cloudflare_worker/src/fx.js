import { ErrorCodes, computeBackoffMs, fetchWithTimeout, parseRetryAfterSeconds, sleep } from './retry.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const DEFAULT_BASE_URL = 'https://api.fxtwitter.com';
const MAX_INLINE_RETRY_AFTER_SEC = 10;

export function getFxBaseUrls(env) {
  const multi = String(env?.FXTWITTER_BASE_URLS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (multi.length) return multi;
  const single = String(env?.FXTWITTER_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  return [single || DEFAULT_BASE_URL];
}

export function tweetIdBigInt(id) {
  try {
    return BigInt(String(id || '0').trim());
  } catch {
    return 0n;
  }
}

export function isNewerId(candidateId, referenceId) {
  if (!referenceId) return true;
  const a = tweetIdBigInt(candidateId);
  const b = tweetIdBigInt(referenceId);
  if (a > 0n && b > 0n) return a > b;
  return String(candidateId) > String(referenceId);
}

export function normalizePhotoUrl(rawUrl, size = 'orig') {
  if (!rawUrl) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (parsed.hostname.toLowerCase() !== 'pbs.twimg.com' || !parsed.pathname.startsWith('/media/')) {
    return rawUrl;
  }

  parsed.searchParams.delete('name');
  const lowerPath = parsed.pathname.toLowerCase();
  const hasExt = IMAGE_EXTS.some((ext) => lowerPath.endsWith(ext));
  if (!hasExt && !parsed.searchParams.has('format')) {
    parsed.searchParams.set('format', 'jpg');
  }
  parsed.searchParams.set('name', size);
  return parsed.toString();
}

export function videoCandidates(media) {
  const seen = new Set();
  const list = [];
  for (const fmt of media.formats || []) {
    if (!fmt?.url || seen.has(fmt.url)) continue;
    if (fmt.container === 'mp4' || /\.mp4(\?|$)/i.test(fmt.url)) {
      seen.add(fmt.url);
      list.push({ url: fmt.url, bitrate: Number(fmt.bitrate) || 0 });
    }
  }
  if (media.url && !seen.has(media.url) && /\.mp4(\?|$)/i.test(media.url)) {
    list.push({ url: media.url, bitrate: Number.MAX_SAFE_INTEGER });
  }
  return list.sort((a, b) => b.bitrate - a.bitrate);
}

export function parseFxTwitterStatus(raw, monitoredUsername, allowedTypes) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.id || '').trim();
  if (!tweetId) return null;

  const mediaObj = raw.media || {};
  const rawItems =
    Array.isArray(mediaObj.all) && mediaObj.all.length
      ? mediaObj.all
      : [...(mediaObj.photos || []), ...(mediaObj.videos || [])];

  const media = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').toLowerCase();
    if (!allowedTypes.has(type)) continue;
    const url = String(item.url || '').trim();
    if (!url) continue;

    const mediaId = String(item.id || i);
    if (type === 'photo') {
      media.push({
        mediaId,
        type: 'photo',
        url: normalizePhotoUrl(url, 'orig'),
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
      });
    } else if (type === 'video' || type === 'gif') {
      media.push({
        mediaId,
        type,
        url,
        thumbnailUrl: String(item.thumbnail_url || ''),
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        duration: Number(item.duration) || 0,
        formats: Array.isArray(item.formats) ? item.formats : [],
      });
    }
  }

  if (!media.length) return null;

  const authorUsername = String(raw.author?.screen_name || '').trim() || monitoredUsername;
  const authorId = raw.author?.id ? String(raw.author.id).trim() : null;
  const isRepost = Boolean(raw.reposted_by);
  const text = String(raw.text || raw.raw_text?.text || '');
  const url = String(raw.url || `https://x.com/${authorUsername}/status/${tweetId}`);

  return {
    tweetId,
    username: monitoredUsername,
    authorUsername,
    authorId,
    text,
    url,
    createdTimestamp: Number(raw.created_timestamp) || 0,
    isRepost,
    media,
  };
}

function classifyHttpError(status, message, url) {
  const msg = String(message || '').toLowerCase();
  const err = new Error(message || `HTTP ${status} on ${url}`);
  err.status = status;
  if (status === 429) {
    err.errorCode = ErrorCodes.FX_429_RATE_LIMIT;
  } else if (status === 403) {
    err.errorCode = msg.includes('suspend') ? ErrorCodes.FX_403_SUSPENDED : ErrorCodes.FX_403_PROTECTED;
    err.noRetry = true;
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
  { retryOn404 = true, forceNoCache = false, baseDelayMs = 400, timeoutMs = 15000 } = {}
) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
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
        lastError.errorCode = attempt + 1 < maxAttempts ? ErrorCodes.FX_404_TRANSIENT : ErrorCodes.FX_404_NOT_FOUND;
      } else if (res.status >= 400) {
        let bodyMsg = '';
        try {
          const parsed = await res.json();
          bodyMsg = parsed?.message || '';
        } catch {
          // ignore
        }
        const err = classifyHttpError(res.status, bodyMsg || `HTTP ${res.status} on ${url}`, url);
        err.noRetry = true;
        throw err;
      } else {
        let data;
        try {
          data = await res.json();
        } catch (jsonErr) {
          const err = new Error(`Invalid JSON from ${url}: ${jsonErr.message}`);
          err.errorCode = ErrorCodes.FX_BAD_JSON;
          lastError = err;
          data = null;
        }
        if (data !== null) {
          if (data?.code && data.code !== 200) {
            const err = classifyHttpError(data.code, data.message || `API code ${data.code}`, url);
            if (data.code === 404 && !retryOn404) {
              err.noRetry = true;
              throw err;
            }
            if (data.code === 404 && retryOn404) {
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

    if (attempt + 1 < maxAttempts && baseDelayMs > 0) {
      const waitMs = customWaitMs !== null ? customWaitMs : computeBackoffMs(attempt, { baseDelayMs });
      await sleep(waitMs);
    }
  }
  throw lastError || new Error(`Failed fetching ${url}`);
}

function isFailoverEligible(err) {
  if (!err || err.isBudgetExceeded) return false;
  return (
    err.errorCode === ErrorCodes.FX_5XX ||
    err.errorCode === ErrorCodes.FX_TIMEOUT ||
    err.errorCode === ErrorCodes.FX_NETWORK ||
    err.errorCode === ErrorCodes.FX_429_RATE_LIMIT ||
    err.status >= 500 ||
    err.status === 429
  );
}

async function fetchEndpointWithCursor(
  baseUrl,
  username,
  kind,
  {
    maxPages = 1,
    stopBeforeId = null,
    startCursor = null,
    autoExpandPages = false,
    allowedTypes,
    fetchImpl,
    maxAttempts = 3,
    baseDelayMs = 400,
    timeoutMs = 15000,
  }
) {
  let cursor = startCursor || null;
  let lastNextCursor = null;
  const seen = new Set();
  const collected = [];
  let pagesLimit = Math.max(1, maxPages);
  let pagesFetched = 0;

  for (let page = 0; page < pagesLimit; page++) {
    let url = `${baseUrl}/2/profile/${encodeURIComponent(username)}/${kind}`;
    if (cursor) url += `?cursor=${encodeURIComponent(cursor)}`;

    const data = await getJsonWithRetry(url, fetchImpl, maxAttempts, {
      retryOn404: true,
      baseDelayMs,
      timeoutMs,
    });
    pagesFetched++;

    const results = Array.isArray(data?.results) ? data.results : [];
    if (!results.length) {
      lastNextCursor = null;
      break;
    }

    let oldestNonRepostId = null;
    for (const raw of results) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.id && !raw.reposted_by) {
        const idStr = String(raw.id);
        if (!oldestNonRepostId || tweetIdBigInt(idStr) < tweetIdBigInt(oldestNonRepostId)) {
          oldestNonRepostId = idStr;
        }
      }
      const tweet = parseFxTwitterStatus(raw, username, allowedTypes);
      if (tweet && !seen.has(tweet.tweetId)) {
        seen.add(tweet.tweetId);
        collected.push(tweet);
      }
    }

    const nextCursor = data?.cursor?.bottom ? String(data.cursor.bottom) : null;
    lastNextCursor = nextCursor && nextCursor !== cursor ? nextCursor : null;

    if (stopBeforeId && oldestNonRepostId && !isNewerId(oldestNonRepostId, stopBeforeId)) {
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
  return { tweets: collected, nextCursor: lastNextCursor, pagesFetched, baseUrl };
}

export async function fetchUserMediaWithCursor(username, options = {}) {
  const {
    baseUrl = DEFAULT_BASE_URL,
    baseUrls = null,
    includeReposts = false,
    maxPages = 1,
    stopBeforeId = null,
    startCursor = null,
    autoExpandPages = false,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    maxAttempts = 3,
    baseDelayMs = 400,
    timeoutMs = 15000,
  } = options;

  const upstreams =
    Array.isArray(baseUrls) && baseUrls.length
      ? baseUrls.map((u) => String(u).replace(/\/+$/, ''))
      : [String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')];

  let lastErr = null;
  for (let idx = 0; idx < upstreams.length; idx++) {
    const upstream = upstreams[idx];
    if (includeReposts) {
      try {
        return await fetchEndpointWithCursor(upstream, username, 'statuses', {
          maxPages,
          stopBeforeId,
          startCursor,
          autoExpandPages,
          allowedTypes,
          fetchImpl,
          maxAttempts,
          baseDelayMs,
          timeoutMs,
        });
      } catch (err) {
        if (err?.isBudgetExceeded) throw err;
        console.warn(`@${username} /statuses failed on ${upstream} (${err.message}), falling back to /media`);
      }
    }

    try {
      return await fetchEndpointWithCursor(upstream, username, 'media', {
        maxPages,
        stopBeforeId,
        startCursor,
        autoExpandPages,
        allowedTypes,
        fetchImpl,
        maxAttempts,
        baseDelayMs,
        timeoutMs,
      });
    } catch (err) {
      lastErr = err;
      if (idx + 1 < upstreams.length && isFailoverEligible(err)) {
        console.warn(`@${username} /media failed on ${upstream} (${err.message}), trying fallback upstream`);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Unable to fetch media for @${username}`);
}

export async function fetchUserMedia(username, options = {}) {
  const res = await fetchUserMediaWithCursor(username, options);
  return res.tweets;
}

export async function fetchSingleStatus(
  username,
  tweetId,
  {
    baseUrl = DEFAULT_BASE_URL,
    baseUrls = null,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    timeoutMs = 15000,
    baseDelayMs = 200,
  } = {}
) {
  const upstreams =
    Array.isArray(baseUrls) && baseUrls.length
      ? baseUrls.map((u) => String(u).replace(/\/+$/, ''))
      : [String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')];

  for (const upstream of upstreams) {
    const url = `${upstream}/${encodeURIComponent(username)}/status/${encodeURIComponent(tweetId)}`;
    try {
      const data = await getJsonWithRetry(url, fetchImpl, 2, {
        retryOn404: false,
        baseDelayMs,
        timeoutMs,
      });
      if (!data?.tweet) return null;
      return parseFxTwitterStatus(data.tweet, username, allowedTypes);
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      if (!isFailoverEligible(err)) return null;
    }
  }
  return null;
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
  for (let idx = 0; idx < upstreams.length; idx++) {
    const upstream = upstreams[idx];
    // Primary: FxTwitter v2 /2/profile/<user>/media (~0.4s and reliable); v1 /<user> is slow (6-8s+) and intermittently 404s.
    const mediaUrl = `${upstream}/2/profile/${encodeURIComponent(clean)}/media`;
    try {
      const mediaData = await getJsonWithRetry(mediaUrl, fetchImpl, maxAttempts, {
        retryOn404: true,
        forceNoCache: false,
        baseDelayMs,
        timeoutMs,
      });
      const results = Array.isArray(mediaData?.results) ? mediaData.results : [];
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
      // Empty /media results: probe v1 once to grab x_user_id / protected flag if available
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
      if (idx + 1 < upstreams.length && isFailoverEligible(err)) continue;
      if (err?.errorCode === ErrorCodes.FX_403_SUSPENDED) {
        return { status: 'suspended', user: null, errorCode: err.errorCode, message: err.message };
      }
      if (err?.errorCode === ErrorCodes.FX_403_PROTECTED) {
        return { status: 'protected', user: null, errorCode: err.errorCode, message: err.message };
      }
      if (err?.status === 404 || err?.errorCode === ErrorCodes.FX_404_NOT_FOUND) {
        // Fallback: check v1 profile once (covers zero-media or v1-only accounts)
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
        return { status: 'not_found', user: null, errorCode: ErrorCodes.FX_404_NOT_FOUND, message: err.message };
      }
      return {
        status: 'error',
        user: null,
        errorCode: err?.errorCode || ErrorCodes.FX_NETWORK,
        message: err?.message || 'Lookup failed',
      };
    }
  }
  return {
    status: 'error',
    user: null,
    errorCode: lastErr?.errorCode || ErrorCodes.FX_NETWORK,
    message: lastErr?.message || 'Lookup failed',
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
    // fall through to Range GET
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
