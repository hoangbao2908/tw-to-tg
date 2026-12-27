import { ErrorCodes, fetchWithTimeout } from '../retry.js';
import {
  attachVoiceOrTextItems,
  buildNormalizedTweet,
  detectNativeMediaPresence,
  normalizeMediaItem,
  tweetIdBigInt,
} from './contract.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const TWEET_RESULT_BASE = 'https://cdn.syndication.twimg.com/tweet-result';
const TIMELINE_BASE = 'https://syndication.twitter.com/srv/timeline-profile/screen-name';

export function computeSyndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, '');
}

function extractSyndicationMedia(rawMediaList, allowedTypes, isQuoteMedia = false) {
  if (!Array.isArray(rawMediaList)) return [];
  const out = [];
  for (let i = 0; i < rawMediaList.length; i++) {
    const m = rawMediaList[i];
    if (!m || typeof m !== 'object') continue;
    const rawType = String(m.type || '').toLowerCase();
    const mappedType = rawType === 'animated_gif' ? 'gif' : rawType;
    const width = Number(m.original_info?.width ?? m.sizes?.large?.w ?? m.width) || 0;
    const height = Number(m.original_info?.height ?? m.sizes?.large?.h ?? m.height) || 0;
    const duration = Number(m.video_info?.duration_millis ? m.video_info.duration_millis / 1000 : 0) || 0;

    if (mappedType === 'video' || mappedType === 'gif') {
      const variants = Array.isArray(m.video_info?.variants) ? m.video_info.variants : [];
      const formats = variants
        .filter((v) => v?.url && (v.content_type === 'video/mp4' || /\.mp4(\?|$)/i.test(v.url)))
        .map((v) => ({ container: 'mp4', url: String(v.url), bitrate: Number(v.bitrate) || 0 }))
        .sort((a, b) => b.bitrate - a.bitrate);
      const bestUrl = formats[0]?.url || '';
      if (!bestUrl) continue;
      const norm = normalizeMediaItem(
        {
          id: m.id_str || m.id || (isQuoteMedia ? `q${i}` : i),
          type: mappedType,
          url: bestUrl,
          thumbnailUrl: m.media_url_https || m.media_url || '',
          width,
          height,
          duration,
          altText: m.ext_alt_text || '',
          formats,
        },
        i,
        allowedTypes,
        isQuoteMedia
      );
      if (norm) out.push(norm);
    } else {
      const photoUrl = String(m.media_url_https || m.media_url || '').trim();
      if (!photoUrl) continue;
      const norm = normalizeMediaItem(
        {
          id: m.id_str || m.id || (isQuoteMedia ? `q${i}` : i),
          type: 'photo',
          url: photoUrl,
          width,
          height,
          altText: m.ext_alt_text || '',
        },
        i,
        allowedTypes,
        isQuoteMedia
      );
      if (norm) out.push(norm);
    }
  }
  return out;
}

export function parseSyndicationTweet(
  raw,
  monitoredUsername,
  allowedTypes = new Set(['photo', 'video', 'gif']),
  { includeQuoteMedia = false, provider = 'syndication_tweet' } = {}
) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.id_str || raw.id || '').trim();
  if (!tweetId) return null;

  const quoted = raw.quoted_tweet || raw.quoted_status;
  const hasAnyNativeMedia =
    detectNativeMediaPresence(raw) || Boolean(includeQuoteMedia && quoted && detectNativeMediaPresence(quoted));
  const rawMedia =
    Array.isArray(raw.mediaDetails) && raw.mediaDetails.length
      ? raw.mediaDetails
      : Array.isArray(raw.extended_entities?.media)
        ? raw.extended_entities.media
        : [];
  let media = extractSyndicationMedia(rawMedia, allowedTypes, false);

  if (includeQuoteMedia) {
    const quotedMedia =
      Array.isArray(quoted?.mediaDetails) && quoted.mediaDetails.length
        ? quoted.mediaDetails
        : Array.isArray(quoted?.extended_entities?.media)
          ? quoted.extended_entities.media
          : [];
    const seenIds = new Set(media.map((m) => m.mediaId));
    for (const qm of extractSyndicationMedia(quotedMedia, allowedTypes, true)) {
      if (!seenIds.has(qm.mediaId)) {
        seenIds.add(qm.mediaId);
        media.push(qm);
      }
    }
  }

  const authorUsername = String(raw.user?.screen_name || '').trim() || monitoredUsername;
  const authorId = raw.user?.id_str ? String(raw.user.id_str).trim() : null;
  const createdTimestamp = raw.created_at ? Math.floor(Date.parse(raw.created_at) / 1000) || 0 : 0;
  const text = String(raw.full_text || raw.text || '');
  const tweetUrl = `https://x.com/${authorUsername}/status/${tweetId}`;
  const isReply = Boolean(raw.in_reply_to_status_id_str || raw.in_reply_to_status_id || raw.in_reply_to_screen_name);

  media = attachVoiceOrTextItems({ media, raw, tweetUrl, text, allowedTypes, hasAnyNativeMedia });
  if (!media.length) return null;

  return buildNormalizedTweet({
    tweetId,
    username: monitoredUsername || authorUsername,
    authorUsername,
    authorId,
    text,
    url: tweetUrl,
    createdTimestamp,
    isRepost: Boolean(raw.retweeted_status),
    isReply,
    isPinned: false,
    isSensitive: Boolean(raw.possibly_sensitive),
    provider,
    media,
  });
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export async function fetchSyndicationStatusDetailed(
  tweetId,
  {
    username = '',
    allowedTypes = new Set(['photo', 'video', 'gif']),
    includeQuoteMedia = false,
    fetchImpl = fetch,
    timeoutMs = 10000,
  } = {}
) {
  const token = computeSyndicationToken(tweetId);
  const url = `${TWEET_RESULT_BASE}?id=${encodeURIComponent(tweetId)}&token=${encodeURIComponent(token)}`;
  const res = await fetchWithTimeout(
    url,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' } },
    { timeoutMs, fetchImpl }
  );
  if (res.status === 404) {
    let parsed = null;
    try {
      const rawText = await res.text();
      if (rawText && rawText.trim()) {
        const candidate = JSON.parse(rawText);
        if (isPlainObject(candidate)) parsed = candidate;
      }
    } catch {
      parsed = null;
    }
    if (
      parsed &&
      (parsed.__typename === 'TweetTombstone' ||
        parsed.tombstone ||
        (typeof parsed.error === 'string' && parsed.error.trim()))
    ) {
      return { status: 'not_found', tweet: null, provider: 'syndication_tweet' };
    }
    const err = new Error(`Syndication tweet endpoint HTTP 404 on ${url}`);
    err.status = 404;
    err.errorCode = ErrorCodes.UPSTREAM_404_ENDPOINT;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error('Syndication tweet HTTP 429');
    err.status = 429;
    err.errorCode = ErrorCodes.SYND_429;
    throw err;
  }
  if (res.status === 403) {
    const err = new Error('Syndication tweet HTTP 403');
    err.status = 403;
    err.errorCode = ErrorCodes.SYND_403;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Syndication tweet HTTP ${res.status}`);
    err.status = res.status;
    err.errorCode = res.status >= 500 ? ErrorCodes.FX_5XX : `SYND_${res.status}`;
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch (jsonErr) {
    const err = new Error(`Invalid JSON from Syndication tweet: ${jsonErr.message}`);
    err.status = 200;
    err.errorCode = ErrorCodes.SYND_BAD_JSON;
    throw err;
  }
  if (!isPlainObject(data)) {
    const err = new Error('Unexpected non-object JSON from Syndication tweet');
    err.status = 200;
    err.errorCode = ErrorCodes.SYND_BAD_JSON;
    throw err;
  }
  if (data.__typename === 'TweetTombstone' || data.tombstone) {
    return { status: 'not_found', tweet: null, provider: 'syndication_tweet' };
  }
  const rawId = String(data.id_str || data.id || '').trim();
  if (!rawId) {
    const err = new Error('Malformed Syndication tweet JSON: missing id_str');
    err.status = 200;
    err.errorCode = ErrorCodes.SYND_BAD_JSON;
    throw err;
  }
  const parsed = parseSyndicationTweet(data, username || data?.user?.screen_name || 'i', allowedTypes, {
    includeQuoteMedia,
    provider: 'syndication_tweet',
  });
  if (!parsed) return { status: 'no_media', tweet: null, provider: 'syndication_tweet' };
  return { status: 'ok', tweet: parsed, provider: 'syndication_tweet' };
}

export async function fetchSyndicationStatus(tweetId, options = {}) {
  const res = await fetchSyndicationStatusDetailed(tweetId, options);
  return res.tweet || null;
}

export function parseSyndicationTimelineHtml(
  html,
  monitoredUsername,
  allowedTypes = new Set(['photo', 'video', 'gif']),
  { includeQuoteMedia = false } = {}
) {
  const match = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
  if (!match) return { validSchema: false, reason: 'missing_next_data', hasEntries: false, entriesCount: 0, tweets: [] };
  let nextData;
  try {
    nextData = JSON.parse(match[1]);
  } catch {
    return { validSchema: false, reason: 'bad_json', hasEntries: false, entriesCount: 0, tweets: [] };
  }
  const entries = nextData?.props?.pageProps?.timeline?.entries;
  if (!Array.isArray(entries)) {
    return { validSchema: false, reason: 'bad_entries', hasEntries: false, entriesCount: 0, tweets: [] };
  }

  const seen = new Set();
  const tweets = [];
  for (const entry of entries) {
    const rawTweet = entry?.content?.tweet;
    if (!rawTweet) continue;
    const parsed = parseSyndicationTweet(rawTweet, monitoredUsername, allowedTypes, {
      includeQuoteMedia,
      provider: 'syndication_tl',
    });
    if (parsed && !seen.has(parsed.tweetId)) {
      seen.add(parsed.tweetId);
      tweets.push(parsed);
    }
  }
  tweets.sort((a, b) => (tweetIdBigInt(b.tweetId) > tweetIdBigInt(a.tweetId) ? 1 : -1));
  return { validSchema: true, reason: 'ok', hasEntries: entries.length > 0, entriesCount: entries.length, tweets };
}

export function extractSyndicationTimelineTweets(
  html,
  monitoredUsername,
  allowedTypes = new Set(['photo', 'video', 'gif']),
  { includeQuoteMedia = false } = {}
) {
  return parseSyndicationTimelineHtml(html, monitoredUsername, allowedTypes, { includeQuoteMedia }).tweets;
}

export async function fetchSyndicationTimeline(
  username,
  {
    allowedTypes = new Set(['photo', 'video', 'gif']),
    includeQuoteMedia = false,
    fetchImpl = fetch,
    timeoutMs = 12000,
  } = {}
) {
  const url = `${TIMELINE_BASE}/${encodeURIComponent(username)}`;
  const res = await fetchWithTimeout(
    url,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } },
    { timeoutMs, fetchImpl }
  );
  if (res.status === 429) {
    const err = new Error('Syndication timeline HTTP 429');
    err.status = 429;
    err.errorCode = ErrorCodes.SYND_429;
    throw err;
  }
  if (res.status === 403) {
    const err = new Error('Syndication timeline HTTP 403');
    err.status = 403;
    err.errorCode = ErrorCodes.SYND_403;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Syndication timeline HTTP ${res.status}`);
    err.status = res.status;
    err.errorCode = res.status >= 500 ? ErrorCodes.FX_5XX : `SYND_${res.status}`;
    throw err;
  }
  const html = await res.text();
  const parsed = parseSyndicationTimelineHtml(html, username, allowedTypes, { includeQuoteMedia });
  if (!parsed.validSchema) {
    const err = new Error(`Syndication timeline bot-wall/bad schema (${parsed.reason}) for @${username}`);
    err.status = 200;
    err.errorCode = ErrorCodes.SYND_BOT_WALL;
    throw err;
  }
  if (!parsed.hasEntries) {
    const err = new Error(`Syndication timeline returned empty entries for @${username}`);
    err.status = 200;
    err.errorCode = ErrorCodes.SYND_EMPTY_TIMELINE;
    throw err;
  }
  return { tweets: parsed.tweets, nextCursor: null, pagesFetched: 1, baseUrl: TIMELINE_BASE, provider: 'syndication_tl' };
}
