import { ErrorCodes, fetchWithTimeout } from '../retry.js';
import {
  attachVoiceOrTextItems,
  buildNormalizedTweet,
  detectNativeMediaPresence,
  normalizeMediaItem,
} from './contract.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const DEFAULT_VX_BASE_URL = 'https://api.vxtwitter.com';

export function parseVxTwitterStatus(
  raw,
  monitoredUsername,
  allowedTypes = new Set(['photo', 'video', 'gif'])
) {
  if (!raw || typeof raw !== 'object') return null;
  const tweetId = String(raw.tweetID || raw.id || '').trim();
  if (!tweetId) return null;

  const hasAnyNativeMedia = detectNativeMediaPresence(raw);
  const rawMedia = Array.isArray(raw.media_extended) ? raw.media_extended : [];
  let media = [];
  for (let i = 0; i < rawMedia.length; i++) {
    const item = rawMedia[i];
    if (!item || typeof item !== 'object') continue;
    const width = Number(item.size?.width ?? item.width) || 0;
    const height = Number(item.size?.height ?? item.height) || 0;
    const duration = Number(item.duration_millis ? item.duration_millis / 1000 : item.duration) || 0;
    const rawType = String(item.type || '').toLowerCase();
    const mappedType = rawType === 'image' ? 'photo' : rawType === 'audio' ? 'voice' : rawType;
    const url = String(item.url || '').trim();
    const norm = normalizeMediaItem(
      {
        id: item.id || `${tweetId}_${i}`,
        type: mappedType,
        url,
        thumbnailUrl: item.thumbnail_url || '',
        width,
        height,
        duration,
        altText: item.altText || '',
        formats: mappedType === 'video' || mappedType === 'gif' || mappedType === 'voice' ? [{ container: 'mp4', url, bitrate: 0 }] : [],
      },
      i,
      allowedTypes,
      false
    );
    if (norm) media.push(norm);
  }

  const authorUsername = String(raw.user_screen_name || '').trim() || monitoredUsername;
  const createdTimestamp = Number(raw.date_epoch) || (raw.date ? Math.floor(Date.parse(raw.date) / 1000) || 0 : 0);
  const text = String(raw.text || '');
  const tweetUrl = String(raw.tweetURL || `https://x.com/${authorUsername}/status/${tweetId}`);
  const isReply = Boolean(raw.replyingTo || raw.replying_to || raw.in_reply_to_status_id);

  media = attachVoiceOrTextItems({ media, raw, tweetUrl, text, allowedTypes, hasAnyNativeMedia });
  if (!media.length) return null;

  return buildNormalizedTweet({
    tweetId,
    username: monitoredUsername || authorUsername,
    authorUsername,
    authorId: null,
    text,
    url: tweetUrl,
    createdTimestamp,
    isRepost: Boolean(raw.retweeting_user),
    isReply,
    isPinned: false,
    isSensitive: Boolean(raw.possibly_sensitive),
    provider: 'vxtwitter',
    media,
  });
}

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

export async function fetchVxTwitterStatusDetailed(
  username,
  tweetId,
  {
    baseUrl = DEFAULT_VX_BASE_URL,
    allowedTypes = new Set(['photo', 'video', 'gif']),
    fetchImpl = fetch,
    timeoutMs = 10000,
  } = {}
) {
  const cleanBase = String(baseUrl || DEFAULT_VX_BASE_URL).replace(/\/+$/, '');
  const safeUser = username || 'i';
  const url = `${cleanBase}/${encodeURIComponent(safeUser)}/status/${encodeURIComponent(tweetId)}`;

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
    const errMsg = typeof parsed?.error === 'string' ? parsed.error.trim() : '';
    if (parsed && errMsg && !isEndpointMissing404Message(errMsg)) {
      return { status: 'not_found', tweet: null, provider: 'vxtwitter' };
    }
    const err = new Error(errMsg || `VxTwitter upstream endpoint HTTP 404 on ${url}`);
    err.status = 404;
    err.errorCode = ErrorCodes.UPSTREAM_404_ENDPOINT;
    throw err;
  }
  if (res.status >= 500) {
    const err = new Error(`VxTwitter HTTP ${res.status}`);
    err.status = res.status;
    err.errorCode = ErrorCodes.VX_5XX;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error('VxTwitter HTTP 429');
    err.status = 429;
    err.errorCode = ErrorCodes.FX_429_RATE_LIMIT;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`VxTwitter HTTP ${res.status}`);
    err.status = res.status;
    err.errorCode = `VX_${res.status}`;
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch (jsonErr) {
    const err = new Error(`Invalid JSON from VxTwitter: ${jsonErr.message}`);
    err.status = 200;
    err.errorCode = ErrorCodes.VX_BAD_JSON;
    throw err;
  }
  if (!isPlainObject(data)) {
    const err = new Error('Unexpected non-object JSON payload from VxTwitter');
    err.status = 200;
    err.errorCode = ErrorCodes.VX_BAD_JSON;
    throw err;
  }
  if (data.error) {
    const errMsg = typeof data.error === 'string' ? data.error.trim() : String(data.error);
    if (isEndpointMissing404Message(errMsg)) {
      const err = new Error(`VxTwitter route error: ${errMsg}`);
      err.status = 404;
      err.errorCode = ErrorCodes.UPSTREAM_404_ENDPOINT;
      throw err;
    }
    return { status: 'not_found', tweet: null, provider: 'vxtwitter' };
  }
  const rawId = String(data.tweetID || data.id || '').trim();
  if (!rawId) {
    const err = new Error('Malformed VxTwitter JSON: missing tweetID');
    err.status = 200;
    err.errorCode = ErrorCodes.VX_BAD_JSON;
    throw err;
  }
  const parsed = parseVxTwitterStatus(data, username || data?.user_screen_name || 'i', allowedTypes);
  if (!parsed) return { status: 'no_media', tweet: null, provider: 'vxtwitter' };
  return { status: 'ok', tweet: parsed, provider: 'vxtwitter' };
}

export async function fetchVxTwitterStatus(username, tweetId, options = {}) {
  const res = await fetchVxTwitterStatusDetailed(username, tweetId, options);
  return res.tweet || null;
}
