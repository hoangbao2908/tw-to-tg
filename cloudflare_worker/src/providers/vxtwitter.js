import { ErrorCodes, fetchWithTimeout } from '../retry.js';
import { buildNormalizedTweet, normalizeMediaItem } from './contract.js';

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

  const rawMedia = Array.isArray(raw.media_extended) ? raw.media_extended : [];
  const media = [];
  for (let i = 0; i < rawMedia.length; i++) {
    const item = rawMedia[i];
    if (!item || typeof item !== 'object') continue;
    const width = Number(item.size?.width ?? item.width) || 0;
    const height = Number(item.size?.height ?? item.height) || 0;
    const duration = Number(item.duration_millis ? item.duration_millis / 1000 : item.duration) || 0;
    const rawType = String(item.type || '').toLowerCase();
    const mappedType = rawType === 'image' ? 'photo' : rawType;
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
        formats: mappedType === 'video' || mappedType === 'gif' ? [{ container: 'mp4', url, bitrate: 0 }] : [],
      },
      i,
      allowedTypes,
      false
    );
    if (norm) media.push(norm);
  }
  if (!media.length) return null;

  const authorUsername = String(raw.user_screen_name || '').trim() || monitoredUsername;
  const createdTimestamp = Number(raw.date_epoch) || (raw.date ? Math.floor(Date.parse(raw.date) / 1000) || 0 : 0);

  return buildNormalizedTweet({
    tweetId,
    username: monitoredUsername || authorUsername,
    authorUsername,
    authorId: null,
    text: String(raw.text || ''),
    url: String(raw.tweetURL || `https://x.com/${authorUsername}/status/${tweetId}`),
    createdTimestamp,
    isRepost: Boolean(raw.retweeting_user),
    isPinned: false,
    isSensitive: Boolean(raw.possibly_sensitive),
    provider: 'vxtwitter',
    media,
  });
}

export async function fetchVxTwitterStatus(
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
  if (res.status === 404) return null;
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
  const data = await res.json();
  if (data?.error) return null;
  return parseVxTwitterStatus(data, username || data?.user_screen_name || 'i', allowedTypes);
}
