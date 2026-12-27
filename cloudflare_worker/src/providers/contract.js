const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

export const VALID_CONTENT_TYPES = ['photo', 'video', 'gif', 'voice', 'text'];
export const DEFAULT_CONTENT_TYPES = ['photo', 'video', 'gif'];
export const CONTENT_TYPE_BITS = {
  photo: 1,
  video: 2,
  gif: 4,
  voice: 8,
  text: 16,
};

const VALID_CONTENT_SET = new Set(VALID_CONTENT_TYPES);
const SPACE_URL_REGEX = /https?:\/\/(?:x|twitter)\.com\/i\/spaces\/[A-Za-z0-9]+/i;

export function parseContentTypes(raw, fallback = DEFAULT_CONTENT_TYPES) {
  const chosen = new Set(
    String(raw || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => VALID_CONTENT_SET.has(s))
  );
  return chosen.size ? chosen : new Set(fallback);
}

export function contentTypesToMask(types) {
  const iter = types instanceof Set ? types : Array.isArray(types) ? types : parseContentTypes(types, []);
  let mask = 0;
  for (const t of iter) {
    const bit = CONTENT_TYPE_BITS[String(t || '').trim().toLowerCase()];
    if (bit) mask |= bit;
  }
  return mask;
}

export function maskToContentTypes(mask) {
  const m = Number(mask) || 0;
  const out = [];
  for (const type of VALID_CONTENT_TYPES) {
    if ((m & CONTENT_TYPE_BITS[type]) !== 0) out.push(type);
  }
  return out;
}

export function extractVoiceOrSpaceUrl(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.audio_space?.url && SPACE_URL_REGEX.test(String(raw.audio_space.url))) {
    return String(raw.audio_space.url);
  }
  const cardUrl = String(raw.card?.url || raw.card?.binding_values?.card_url?.string_value || '');
  if (cardUrl && SPACE_URL_REGEX.test(cardUrl)) return cardUrl;
  const text = String(raw.text || raw.full_text || raw.raw_text?.text || '');
  const m = text.match(SPACE_URL_REGEX);
  if (m) return m[0];
  for (const u of raw.entities?.urls || []) {
    const expanded = String(u?.expanded_url || u?.url || '');
    if (SPACE_URL_REGEX.test(expanded)) return expanded;
  }
  const cardName = String(raw.card?.name || '');
  if (/audiospace|voice/i.test(cardName)) {
    return String(raw.url || '');
  }
  if (raw.voiceInfo || raw.voice_info) {
    return String(raw.url || '');
  }
  return null;
}

export function detectNativeMediaPresence(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw.media?.all) && raw.media.all.length > 0) return true;
  if (Array.isArray(raw.media?.photos) && raw.media.photos.length > 0) return true;
  if (Array.isArray(raw.media?.videos) && raw.media.videos.length > 0) return true;
  if (Array.isArray(raw.media_extended) && raw.media_extended.length > 0) return true;
  if (Array.isArray(raw.mediaDetails) && raw.mediaDetails.length > 0) return true;
  if (Array.isArray(raw.extended_entities?.media) && raw.extended_entities.media.length > 0) return true;
  if (extractVoiceOrSpaceUrl(raw)) return true;
  return false;
}

export function attachVoiceOrTextItems({
  media,
  raw,
  tweetUrl,
  text,
  allowedTypes,
  hasAnyNativeMedia = false,
}) {
  const out = Array.isArray(media) ? [...media] : [];
  const hasVoiceAlready = out.some((m) => m.type === 'voice');

  if (allowedTypes?.has('voice') && !hasVoiceAlready) {
    const spaceOrVoiceUrl = extractVoiceOrSpaceUrl(raw);
    if (spaceOrVoiceUrl) {
      out.push({
        mediaId: 'voice',
        type: 'voice',
        url: spaceOrVoiceUrl || String(tweetUrl || ''),
        thumbnailUrl: '',
        width: 0,
        height: 0,
        duration: 0,
        altText: '',
        isQuoteMedia: false,
        isLinkOnly: true,
        formats: [],
      });
    }
  }

  // Only emit text pseudo-item when the ORIGINAL tweet had no native media at all,
  // preventing a filtered video post from masquerading as a fake text-only post.
  const hasAnyItem = out.length > 0 || hasAnyNativeMedia;
  if (allowedTypes?.has('text') && !hasAnyItem && String(text || '').trim().length > 0) {
    out.push({
      mediaId: 'text',
      type: 'text',
      url: String(tweetUrl || ''),
      thumbnailUrl: '',
      width: 0,
      height: 0,
      duration: 0,
      altText: '',
      isQuoteMedia: false,
      formats: [],
    });
  }
  return out;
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
  for (const fmt of media?.formats || []) {
    if (!fmt?.url || seen.has(fmt.url)) continue;
    if (fmt.container === 'mp4' || /\.mp4(\?|$)/i.test(fmt.url)) {
      seen.add(fmt.url);
      list.push({ url: fmt.url, bitrate: Number(fmt.bitrate) || 0 });
    }
  }
  if (media?.url && !seen.has(media.url) && /\.mp4(\?|$)/i.test(media.url)) {
    list.push({ url: media.url, bitrate: Number.MAX_SAFE_INTEGER });
  }
  return list.sort((a, b) => b.bitrate - a.bitrate);
}

export function normalizeMediaItem(item, index = 0, allowedTypes = new Set(DEFAULT_CONTENT_TYPES), isQuoteMedia = false) {
  if (!item || typeof item !== 'object') return null;
  let type = String(item.type || '').toLowerCase();
  if (type === 'image') type = 'photo';
  if (type === 'animated_gif') type = 'gif';
  if (type === 'audio' || type === 'voice') type = 'voice';
  if (!allowedTypes.has(type)) return null;

  const url = String(item.url || '').trim();
  if (!url) return null;

  const mediaId = String(item.mediaId ?? item.id ?? (isQuoteMedia ? `q${index}` : index));
  const altText = String(item.altText || item.ext_alt_text || '').trim();

  if (type === 'photo') {
    return {
      mediaId,
      type: 'photo',
      url: normalizePhotoUrl(url, 'orig'),
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      altText,
      isQuoteMedia: Boolean(isQuoteMedia),
    };
  }
  if (type === 'text') {
    return {
      mediaId: mediaId || 'text',
      type: 'text',
      url,
      altText: '',
      isQuoteMedia: false,
    };
  }
  const formats = Array.isArray(item.formats) ? item.formats : [];
  const hasMp4 = /\.mp4(\?|$)/i.test(url) || formats.some((f) => f?.container === 'mp4' || /\.mp4(\?|$)/i.test(String(f?.url || '')));
  const isLinkOnly = type === 'voice' ? Boolean(item.isLinkOnly || !hasMp4) : false;
  return {
    mediaId,
    type,
    url,
    thumbnailUrl: String(item.thumbnailUrl || item.thumbnail_url || ''),
    width: Number(item.width) || 0,
    height: Number(item.height) || 0,
    duration: Number(item.duration) || 0,
    altText,
    isQuoteMedia: Boolean(isQuoteMedia),
    isLinkOnly,
    formats,
  };
}

export function buildNormalizedTweet({
  tweetId,
  username,
  authorUsername,
  authorId = null,
  text = '',
  url = '',
  createdTimestamp = 0,
  isRepost = false,
  isReply = false,
  isPinned = false,
  isSensitive = false,
  provider = 'fxtwitter',
  media = [],
}) {
  const cleanId = String(tweetId || '').trim();
  if (!cleanId || !Array.isArray(media) || !media.length) return null;
  const finalAuthor = String(authorUsername || username || '').trim() || String(username || '').trim();
  const finalMonitored = String(username || finalAuthor).trim();
  return {
    tweetId: cleanId,
    username: finalMonitored,
    authorUsername: finalAuthor,
    authorId: authorId ? String(authorId).trim() : null,
    text: String(text || ''),
    url: String(url || `https://x.com/${finalAuthor}/status/${cleanId}`),
    createdTimestamp: Number(createdTimestamp) || 0,
    isRepost: Boolean(isRepost),
    isReply: Boolean(isReply),
    isPinned: Boolean(isPinned),
    isSensitive: Boolean(isSensitive),
    provider: String(provider || 'fxtwitter'),
    media,
  };
}
