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

export function normalizeMediaItem(item, index = 0, allowedTypes = new Set(['photo', 'video', 'gif']), isQuoteMedia = false) {
  if (!item || typeof item !== 'object') return null;
  let type = String(item.type || '').toLowerCase();
  if (type === 'image') type = 'photo';
  if (type === 'animated_gif') type = 'gif';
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
    formats: Array.isArray(item.formats) ? item.formats : [],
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
    isPinned: Boolean(isPinned),
    isSensitive: Boolean(isSensitive),
    provider: String(provider || 'fxtwitter'),
    media,
  };
}
