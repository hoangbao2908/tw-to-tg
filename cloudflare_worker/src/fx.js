const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/1.0)';
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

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
  const rawItems = Array.isArray(mediaObj.all) && mediaObj.all.length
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
  const isRepost = Boolean(raw.reposted_by);
  const text = String(raw.text || raw.raw_text?.text || '');
  const url = String(raw.url || `https://x.com/${authorUsername}/status/${tweetId}`);

  return {
    tweetId,
    username: monitoredUsername,
    authorUsername,
    text,
    url,
    createdTimestamp: Number(raw.created_timestamp) || 0,
    isRepost,
    media,
  };
}

async function getJsonWithRetry(
  url,
  fetchImpl = fetch,
  maxAttempts = 3,
  { retryOn404 = true, baseDelayMs = 400 } = {}
) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
      if (attempt > 0) headers['Cache-Control'] = 'no-cache';
      const res = await fetchImpl(url, { headers });
      if (res.status === 429) {
        lastError = new Error(`HTTP 429 on ${url}`);
        lastError.status = 429;
      } else if (res.status >= 500) {
        lastError = new Error(`HTTP ${res.status} on ${url}`);
        lastError.status = res.status;
      } else if (res.status === 404 && retryOn404) {
        lastError = new Error(`HTTP 404 on ${url}`);
        lastError.status = 404;
      } else if (res.status >= 400) {
        const err = new Error(`HTTP ${res.status} on ${url}`);
        err.status = res.status;
        err.noRetry = true;
        throw err;
      } else {
        const data = await res.json();
        if (data?.code && data.code !== 200) {
          const err = new Error(data.message || `API code ${data.code}`);
          err.status = data.code;
          if (data.code === 404 && !retryOn404) {
            err.noRetry = true;
            throw err;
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
    } catch (err) {
      if (err?.noRetry) throw err;
      lastError = err;
    }
    if (attempt + 1 < maxAttempts && baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
    }
  }
  throw lastError || new Error(`Failed fetching ${url}`);
}

async function fetchEndpoint(
  baseUrl,
  username,
  kind,
  { maxPages, stopBeforeId, allowedTypes, fetchImpl, maxAttempts = 3, baseDelayMs = 400 }
) {
  let cursor = null;
  const seen = new Set();
  const collected = [];

  for (let page = 0; page < Math.max(1, maxPages); page++) {
    let url = `${baseUrl}/2/profile/${encodeURIComponent(username)}/${kind}`;
    if (cursor) url += `?cursor=${encodeURIComponent(cursor)}`;

    const data = await getJsonWithRetry(url, fetchImpl, maxAttempts, { retryOn404: true, baseDelayMs });
    const results = Array.isArray(data?.results) ? data.results : [];
    if (!results.length) break;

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

    if (stopBeforeId && oldestNonRepostId && !isNewerId(oldestNonRepostId, stopBeforeId)) {
      break;
    }

    const nextCursor = data?.cursor?.bottom || null;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = String(nextCursor);
  }

  collected.sort((a, b) => (tweetIdBigInt(b.tweetId) > tweetIdBigInt(a.tweetId) ? 1 : -1));
  return collected;
}

export async function fetchUserMedia(username, options) {
  const {
    baseUrl = 'https://api.fxtwitter.com',
    includeReposts = false,
    maxPages = 1,
    stopBeforeId = null,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    maxAttempts = 3,
    baseDelayMs = 400,
  } = options;

  if (includeReposts) {
    try {
      return await fetchEndpoint(baseUrl, username, 'statuses', {
        maxPages,
        stopBeforeId,
        allowedTypes,
        fetchImpl,
        maxAttempts,
        baseDelayMs,
      });
    } catch (err) {
      console.warn(`@${username} /statuses failed (${err.message}), falling back to /media`);
    }
  }

  return fetchEndpoint(baseUrl, username, 'media', {
    maxPages,
    stopBeforeId,
    allowedTypes,
    fetchImpl,
    maxAttempts,
    baseDelayMs,
  });
}

export async function fetchProfile(
  username,
  { baseUrl = 'https://api.fxtwitter.com', fetchImpl = fetch, maxAttempts = 3, baseDelayMs = 400 } = {}
) {
  const clean = String(username || '').trim().replace(/^@+/, '');
  if (!clean) return null;
  const url = `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(clean)}`;
  try {
    const data = await getJsonWithRetry(url, fetchImpl, maxAttempts, { retryOn404: true, baseDelayMs });
    return data?.user || null;
  } catch (err) {
    if (err?.status === 404) return null;
    throw err;
  }
}

export async function probeContentLength(url, fetchImpl = fetch) {
  try {
    const head = await fetchImpl(url, { method: 'HEAD', headers: { 'User-Agent': USER_AGENT } });
    if (head.ok) {
      const len = Number(head.headers.get('content-length') || 0);
      if (len > 0) return len;
    }
  } catch {
    // fall through
  }
  try {
    const range = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-0' },
    });
    const m = /\/(\d+)\s*$/.exec(range.headers.get('content-range') || '');
    if (m) return Number(m[1]);
  } catch {
    // ignore
  }
  return 0;
}
