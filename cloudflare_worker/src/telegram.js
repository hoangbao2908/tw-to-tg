import { normalizePhotoUrl, probeMedia, videoCandidates } from './fx.js';
import { ErrorCodes, computeBackoffMs, fetchWithTimeout, sleep } from './retry.js';
import { redactSecrets, signDownloadUrl } from './security.js';
import { parseRecipientTarget } from './storage.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const DEFAULT_TG_API_BASE = 'https://api.telegram.org';
const MAX_CAPTION_LEN = 1024;
const MAX_URL_VIDEO_BYTES = 19 * 1024 * 1024; // Telegram URL-fetch limit is ~20 MB
const MAX_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024; // Telegram sendPhoto upload limit
const MAX_DOCUMENT_BYTES = 45 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 200 * 1024; // Telegram thumbnail limit is 200 KB
const MAX_INLINE_RETRY_AFTER_SEC = 10;
const STREAM_UPLOAD_TIMEOUT_MS = 60000;
const textEncoder = new TextEncoder();

export function getTelegramApiBaseUrl(env) {
  const raw = String(env?.TELEGRAM_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return DEFAULT_TG_API_BASE;
  try {
    const parsed = new URL(raw);
    const isLocalHttp =
      parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol === 'https:' || isLocalHttp) {
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_TG_API_BASE;
}

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
};

export function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDate(ts) {
  if (!ts) return '';
  return new Date(ts * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

function formatSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

export function needsPhotoDownscale(media) {
  if (!media.width || !media.height) return false;
  if (media.width + media.height > 10000) return true;
  return Math.max(media.width, media.height) / Math.min(media.width, media.height) > 20;
}

export function detectMediaExtension(url, contentType = '', mediaType = 'photo') {
  if (mediaType === 'video' || mediaType === 'gif') return 'mp4';
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (ct === 'image/png') return 'png';
  if (ct === 'image/webp') return 'webp';
  if (ct === 'image/gif') return 'gif';
  if (ct === 'image/jpeg' || ct === 'image/jpg') return 'jpg';
  if (ct === 'video/mp4') return 'mp4';

  try {
    const parsed = new URL(url);
    const lowerPath = parsed.pathname.toLowerCase();
    for (const ext of ['png', 'webp', 'gif', 'jpeg', 'jpg', 'mp4']) {
      if (lowerPath.endsWith(`.${ext}`)) return ext === 'jpeg' ? 'jpg' : ext;
    }
    const fmt = (parsed.searchParams.get('format') || '').toLowerCase();
    if (['png', 'webp', 'gif', 'jpeg', 'jpg'].includes(fmt)) return fmt === 'jpeg' ? 'jpg' : fmt;
  } catch {
    // ignore
  }
  return 'jpg';
}

export function validateMagicBytes(bytes, mediaType = 'photo') {
  if (!bytes || bytes.length < 12) return false;
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  if (mediaType === 'video' || mediaType === 'gif') {
    // MP4 box signature: bytes 4..7 == 'ftyp'
    return b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
  }
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  // PNG: 89 50 4E 47
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  // GIF: GIF8
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true;
  // WEBP: RIFF....WEBP
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return true;
  }
  return false;
}

const STRINGS = {
  en: {
    repostedFrom: 'reposted from',
    viewOriginal: 'View on X',
    viewShort: 'View post',
    playFullVideo: '▶️ Play full video',
    downloadMp4: '⬇️ Download MP4',
    downloadHd: (size) => (size ? `⬇️ Download HD (${size})` : '⬇️ Download HD'),
    listenOnX: '🎧 Listen on X',
    voiceLabel: 'Voice',
    openOnX: '🔗 Open on X',
    openPhoto: '🖼️ Open original photo',
    originalDoc: '📎 Original uncompressed file',
    spoilerDocSkipped: '🔒 Original uncompressed file skipped because spoiler mode is ON.',
    videoTooBig: 'Video exceeds Telegram Bot direct fetch limit. Tap below to play the original.',
    gifFailed: 'Could not send GIF directly. Tap below to view.',
    photoFailed: 'Could not send photo directly. Tap below to view the original.',
  },
  vi: {
    repostedFrom: 'đăng lại từ',
    viewOriginal: 'Xem bài gốc trên X',
    viewShort: 'Xem bài gốc',
    playFullVideo: '▶️ Xem video đầy đủ',
    downloadMp4: '⬇️ Tải MP4',
    downloadHd: (size) => (size ? `⬇️ Tải bản HD (${size})` : '⬇️ Tải bản HD'),
    listenOnX: '🎧 Nghe trên X',
    voiceLabel: 'Voice',
    openOnX: '🔗 Mở trên X',
    openPhoto: '🖼️ Mở ảnh gốc',
    originalDoc: '📎 File gốc không nén',
    spoilerDocSkipped: '🔒 Đã bỏ qua file gốc không nén vì chế độ làm mờ (spoiler) đang BẬT.',
    videoTooBig: 'Video vượt giới hạn tải trực tiếp của Telegram Bot. Nhấn nút bên dưới để xem bản gốc.',
    gifFailed: 'Không gửi được GIF trực tiếp. Nhấn nút bên dưới để xem.',
    photoFailed: 'Không gửi được ảnh trực tiếp. Nhấn nút bên dưới để xem ảnh gốc.',
  },
};

function getStrings(language) {
  return STRINGS[language === 'vi' ? 'vi' : 'en'];
}

export function buildCaption(tweet, note = '', mediaTypes = null, language = 'en', { includeAltText = false } = {}) {
  const s = getStrings(language);
  const types = mediaTypes || new Set(tweet.media.map((m) => m.type));
  let icon = '📦';
  if (types.size === 1) {
    if (types.has('photo')) icon = '📸';
    else if (types.has('video')) icon = '🎬';
    else if (types.has('gif')) icon = '🎞️';
    else if (types.has('voice')) icon = '🎙️';
    else if (types.has('text')) icon = '📝';
  }

  const ts = formatDate(tweet.createdTimestamp);
  let header = `${icon} <b>@${escapeHtml(tweet.username)}</b>${ts ? ` · ${ts}` : ''}`;
  if (tweet.isRepost && tweet.authorUsername.toLowerCase() !== tweet.username.toLowerCase()) {
    header += `\n🔁 ${s.repostedFrom} <b>@${escapeHtml(tweet.authorUsername)}</b>`;
  }

  let altBlock = '';
  if (includeAltText) {
    const alts = (tweet.media || [])
      .map((m) => String(m.altText || '').trim())
      .filter(Boolean)
      .slice(0, 2);
    if (alts.length) {
      const joined = alts.join(' | ').slice(0, 220);
      altBlock = `\n\n<i>ALT: ${escapeHtml(joined)}</i>`;
    }
  }

  const footer = `<a href="${escapeHtml(tweet.url)}">🔗 ${s.viewOriginal}</a>`;
  const noteBlock = note ? `\n\n${note}` : '';
  const rawBody = String(tweet.text || '').trim();

  const compose = (body) => {
    const bodyBlock = body ? `\n\n${escapeHtml(body)}` : '';
    return `${header}${bodyBlock}${altBlock}${noteBlock}\n\n${footer}`;
  };

  const full = compose(rawBody);
  if (full.length <= MAX_CAPTION_LEN) return full;

  let lo = 0;
  let hi = rawBody.length;
  let best = compose('');
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const slice = rawBody.slice(0, mid).trimEnd() + (mid < rawBody.length ? '…' : '');
    const candidate = compose(slice);
    if (candidate.length <= MAX_CAPTION_LEN) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best.length <= MAX_CAPTION_LEN ? best : `${header}\n\n${footer}`.slice(0, MAX_CAPTION_LEN);
}

const MAX_TEXT_MSG_LEN = 4096;

export function buildTextPostMessage(tweet, { language = 'en', sensitiveMode = 'off' } = {}) {
  const s = getStrings(language);
  const ts = formatDate(tweet.createdTimestamp);
  let header = `📝 <b>@${escapeHtml(tweet.username)}</b>${ts ? ` · ${ts}` : ''}`;
  if (tweet.isRepost && tweet.authorUsername && tweet.authorUsername.toLowerCase() !== tweet.username.toLowerCase()) {
    header += `\n🔁 ${s.repostedFrom} <b>@${escapeHtml(tweet.authorUsername)}</b>`;
  }
  const footer = `<a href="${escapeHtml(tweet.url)}">🔗 ${s.viewOriginal}</a>`;
  const rawBody = String(tweet.text || '').trim();
  const useSpoiler = sensitiveMode === 'on' && Boolean(tweet?.isSensitive);

  const compose = (body) => {
    const escaped = escapeHtml(body);
    const bodyBlock = body ? `\n\n${useSpoiler ? `<tg-spoiler>${escaped}</tg-spoiler>` : escaped}` : '';
    return `${header}${bodyBlock}\n\n${footer}`;
  };

  const full = compose(rawBody);
  if (full.length <= MAX_TEXT_MSG_LEN) return full;

  let lo = 0;
  let hi = rawBody.length;
  let best = compose('');
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const slice = rawBody.slice(0, mid).trimEnd() + (mid < rawBody.length ? '…' : '');
    const candidate = compose(slice);
    if (candidate.length <= MAX_TEXT_MSG_LEN) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best.length <= MAX_TEXT_MSG_LEN ? best : `${header}\n\n${footer}`.slice(0, MAX_TEXT_MSG_LEN);
}

function classifyTelegramError(status, description, method) {
  const desc = String(description || '');
  const lower = desc.toLowerCase();
  const err = new Error(`Telegram ${method} failed (${status}): ${desc}`);
  err.status = status;

  if (status === 401) {
    err.errorCode = ErrorCodes.TG_401_UNAUTHORIZED;
    err.noRetry = true;
  } else if (status === 403 || lower.includes('bot was blocked') || lower.includes('bot was kicked')) {
    err.errorCode = ErrorCodes.TG_403_BLOCKED;
    err.noRetry = true;
  } else if (status === 404 || lower.includes('chat not found')) {
    err.errorCode = ErrorCodes.TG_404_CHAT_NOT_FOUND;
    err.noRetry = true;
  } else if (status === 429) {
    err.errorCode = ErrorCodes.TG_429;
  } else if (status >= 500) {
    err.errorCode = ErrorCodes.TG_5XX;
  } else if (
    lower.includes('failed to get http url content') ||
    lower.includes('wrong file identifier') ||
    lower.includes('webpage_curl_failed') ||
    lower.includes('photo_invalid_dimensions') ||
    lower.includes('photo_save_file_invalid') ||
    lower.includes('photo_ext_invalid') ||
    lower.includes('image_process_failed') ||
    lower.includes('file_too_big') ||
    lower.includes('media_invalid')
  ) {
    err.errorCode = ErrorCodes.TG_400_BAD_MEDIA;
    err.noRetry = true;
  } else {
    err.errorCode = ErrorCodes.TG_400_BAD_REQUEST;
    err.noRetry = true;
  }
  return err;
}

export async function callTelegram(
  botToken,
  method,
  body,
  fetchImpl = fetch,
  isFormData = false,
  { maxAttempts = 3, baseDelayMs = 400, timeoutMs = 25000, apiBaseUrl = DEFAULT_TG_API_BASE } = {}
) {
  const base = String(apiBaseUrl || DEFAULT_TG_API_BASE).replace(/\/+$/, '');
  const url = `${base}/bot${botToken}/${method}`;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let customWaitMs = null;
    try {
      const res = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
          body: isFormData ? body : JSON.stringify(body),
        },
        { timeoutMs, fetchImpl }
      );
      const payload = await res.json().catch(() => ({}));
      if (res.ok && payload?.ok) return payload;

      const err = classifyTelegramError(res.status, payload?.description || res.statusText, method);
      err.message = redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken });

      if (res.status === 429) {
        const retryAfter = Number(payload?.parameters?.retry_after || 3);
        err.retryAfter = retryAfter;
        if (retryAfter > MAX_INLINE_RETRY_AFTER_SEC) {
          err.noRetry = true;
          throw err;
        }
        customWaitMs = (retryAfter + 0.5) * 1000;
        lastError = err;
      } else if (err.noRetry) {
        throw err;
      } else {
        lastError = err;
      }
    } catch (err) {
      if (err?.noRetry || err?.isBudgetExceeded) throw err;
      if (!err.errorCode) {
        err.errorCode = err?.isTimeout ? ErrorCodes.TG_TIMEOUT : ErrorCodes.TG_NETWORK;
      }
      err.message = redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken });
      lastError = err;
    }

    if (attempt + 1 < maxAttempts && baseDelayMs > 0) {
      const waitMs = customWaitMs !== null ? customWaitMs : computeBackoffMs(attempt, { baseDelayMs });
      await sleep(waitMs);
    }
  }
  throw lastError || new Error(`Telegram ${method} failed after retries`);
}

function isPermanentChatError(err) {
  return (
    err?.errorCode === ErrorCodes.TG_403_BLOCKED ||
    err?.errorCode === ErrorCodes.TG_404_CHAT_NOT_FOUND
  );
}

function isCriticalOrStopError(err) {
  return (
    err?.isBudgetExceeded ||
    err?.errorCode === ErrorCodes.TG_401_UNAUTHORIZED ||
    (err?.errorCode === ErrorCodes.TG_429 && Number(err?.retryAfter || 0) > MAX_INLINE_RETRY_AFTER_SEC) ||
    isPermanentChatError(err)
  );
}

function extractFileId(payload, kind) {
  const result = payload?.result;
  if (!result) return null;
  if (kind === 'photo' && Array.isArray(result.photo) && result.photo.length) {
    return result.photo[result.photo.length - 1]?.file_id || null;
  }
  if (kind === 'video') return result.video?.file_id || null;
  if (kind === 'gif' || kind === 'animation') return result.animation?.file_id || result.document?.file_id || null;
  if (kind === 'doc' || kind === 'document') return result.document?.file_id || null;
  return null;
}

function applyTargetAndSpoiler(payload, target, useSpoiler = false, isFormData = false) {
  if (isFormData) {
    payload.append('chat_id', String(target.chatId));
    if (target.threadId) payload.append('message_thread_id', String(target.threadId));
    if (useSpoiler) payload.append('has_spoiler', 'true');
  } else {
    payload.chat_id = target.chatId;
    if (target.threadId) payload.message_thread_id = target.threadId;
    if (useSpoiler) payload.has_spoiler = true;
  }
  return payload;
}

async function sendOversizedLinkCard(
  botToken,
  target,
  tweet,
  media,
  playUrl,
  sizeBytes,
  reason,
  fetchImpl,
  language = 'en',
  buttonLabelOverride = null,
  { useSpoiler = false, includeAltText = false, downloadUrl = null, apiBaseUrl = DEFAULT_TG_API_BASE } = {}
) {
  const s = getStrings(language);
  const facts = [formatSize(sizeBytes), media.duration ? `${Math.round(media.duration)}s` : ''].filter(Boolean);
  const note = `${facts.length ? `📦 ${facts.join(' · ')}\n` : ''}⚠️ ${escapeHtml(reason)}`;
  const caption = buildCaption(tweet, note, new Set([media.type]), language, { includeAltText });
  const keyboard = [];
  if (playUrl) {
    const label = buttonLabelOverride || `${s.playFullVideo}${sizeBytes ? ` (${formatSize(sizeBytes)})` : ''}`;
    if (downloadUrl) {
      keyboard.push([
        { text: label, url: playUrl },
        { text: s.downloadMp4, url: downloadUrl },
      ]);
    } else {
      keyboard.push([{ text: label, url: playUrl }]);
    }
  } else if (downloadUrl) {
    keyboard.push([{ text: s.downloadMp4, url: downloadUrl }]);
  }
  keyboard.push([{ text: s.openOnX, url: tweet.url }]);

  if (media.thumbnailUrl) {
    try {
      const payload = applyTargetAndSpoiler(
        {
          photo: normalizePhotoUrl(media.thumbnailUrl, 'large'),
          caption,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: keyboard },
        },
        target,
        useSpoiler
      );
      return await callTelegram(botToken, 'sendPhoto', payload, fetchImpl, false, { apiBaseUrl });
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      // fall through to sendMessage without thumbnail
    }
  }

  const msgPayload = applyTargetAndSpoiler(
    {
      text: caption,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
      disable_web_page_preview: true,
    },
    target,
    false
  );
  return callTelegram(botToken, 'sendMessage', msgPayload, fetchImpl, false, { apiBaseUrl });
}

async function downloadAndValidate(url, mediaType, maxBytes, fetchImpl) {
  const res = await fetchWithTimeout(url, {}, { timeoutMs: 20000, fetchImpl });
  if (res.status === 403 || res.status === 404 || res.status === 410) {
    const err = new Error(`Media URL expired (${res.status})`);
    err.errorCode = ErrorCodes.MEDIA_EXPIRED;
    err.expired = true;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`Media download failed (${res.status})`);
    err.errorCode = ErrorCodes.MEDIA_INVALID_TYPE;
    throw err;
  }
  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    const err = new Error(`Unexpected text/html response for ${mediaType}`);
    err.errorCode = ErrorCodes.MEDIA_BAD_MAGIC_BYTES;
    throw err;
  }
  const headerLen = Number(res.headers.get('content-length') || 0);
  if (headerLen > maxBytes) {
    const err = new Error(`Media exceeds limit (${headerLen} > ${maxBytes})`);
    err.errorCode = ErrorCodes.MEDIA_TOO_LARGE;
    throw err;
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    const err = new Error(`Media exceeds limit (${buf.byteLength} > ${maxBytes})`);
    err.errorCode = ErrorCodes.MEDIA_TOO_LARGE;
    throw err;
  }
  if (!validateMagicBytes(buf, mediaType)) {
    const err = new Error(`Invalid magic bytes for ${mediaType}`);
    err.errorCode = ErrorCodes.MEDIA_BAD_MAGIC_BYTES;
    throw err;
  }
  const ext = detectMediaExtension(url, contentType, mediaType);
  const mime = MIME_BY_EXT[ext] || (mediaType === 'photo' ? 'image/jpeg' : 'video/mp4');
  return { blob: new Blob([buf], { type: mime }), size: buf.byteLength, ext, contentType };
}

async function sendOrigPhotoDocument(
  botToken,
  target,
  tweet,
  media,
  fetchImpl,
  language = 'en',
  fileIdCache = null,
  apiBaseUrl = DEFAULT_TG_API_BASE
) {
  const s = getStrings(language);
  const cacheKey = `doc:${media.mediaId}`;
  const cachedId = fileIdCache?.get(cacheKey);
  if (cachedId) {
    const payload = applyTargetAndSpoiler(
      {
        document: cachedId,
        caption: `${s.originalDoc} — @${tweet.username}`,
      },
      target,
      false
    );
    await callTelegram(botToken, 'sendDocument', payload, fetchImpl, false, { apiBaseUrl });
    return;
  }

  const origUrl = normalizePhotoUrl(media.url, 'orig');
  const dl = await downloadAndValidate(origUrl, 'photo', MAX_DOCUMENT_BYTES, fetchImpl);
  const form = new FormData();
  applyTargetAndSpoiler(form, target, false, true);
  form.append('caption', `${s.originalDoc} — @${tweet.username}`);
  form.append('document', dl.blob, `${tweet.username}_${tweet.tweetId}_${media.mediaId}.${dl.ext}`);
  const resp = await callTelegram(botToken, 'sendDocument', form, fetchImpl, true, { apiBaseUrl });
  const fid = extractFileId(resp, 'doc');
  if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
}

async function sendSinglePhotoWithFallback(
  botToken,
  target,
  tweet,
  photo,
  caption,
  fetchImpl,
  lang,
  { sendAsDoc = false, useSpoiler = false, includeAltText = false, fileIdCache = null, apiBaseUrl = DEFAULT_TG_API_BASE } = {}
) {
  const s = getStrings(lang);
  const origUrl = normalizePhotoUrl(photo.url, 'orig');
  const largeUrl = normalizePhotoUrl(photo.url, 'large');
  const primaryUrl = needsPhotoDownscale(photo) ? largeUrl : origUrl;

  if (needsPhotoDownscale(photo) && !sendAsDoc) {
    console.warn(`Photo ${tweet.tweetId}/${photo.mediaId} downscaled to large (SEND_AS_DOCUMENT is off)`);
  }

  const cacheKey = `photo:${photo.mediaId}`;
  const cachedId = fileIdCache?.get(cacheKey);
  const basePayload = applyTargetAndSpoiler(
    { ...(caption ? { caption, parse_mode: 'HTML' } : {}) },
    target,
    useSpoiler
  );

  // 0) Reuse Telegram file_id across recipients (#8)
  if (cachedId) {
    try {
      await callTelegram(botToken, 'sendPhoto', { ...basePayload, photo: cachedId }, fetchImpl, false, { apiBaseUrl });
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }
  }

  // 1) Try primary URL
  try {
    const resp = await callTelegram(botToken, 'sendPhoto', { ...basePayload, photo: primaryUrl }, fetchImpl, false, { apiBaseUrl });
    const fid = extractFileId(resp, 'photo');
    if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
    return 'sent';
  } catch (err) {
    if (isCriticalOrStopError(err)) throw err;
  }

  // 2) Try large URL if primary was orig
  if (primaryUrl !== largeUrl) {
    try {
      const resp = await callTelegram(botToken, 'sendPhoto', { ...basePayload, photo: largeUrl }, fetchImpl, false, { apiBaseUrl });
      const fid = extractFileId(resp, 'photo');
      if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }
  }

  // 3) Binary FormData upload fallback (handles Telegram's 5 MB URL-fetch cap for photos)
  for (const candidateUrl of primaryUrl === largeUrl ? [largeUrl] : [origUrl, largeUrl]) {
    try {
      const dl = await downloadAndValidate(candidateUrl, 'photo', MAX_PHOTO_UPLOAD_BYTES, fetchImpl);
      const form = new FormData();
      applyTargetAndSpoiler(form, target, useSpoiler, true);
      if (caption) {
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
      }
      form.append('photo', dl.blob, `${tweet.username}_${tweet.tweetId}_${photo.mediaId}.${dl.ext}`);
      const resp = await callTelegram(botToken, 'sendPhoto', form, fetchImpl, true, { apiBaseUrl });
      const fid = extractFileId(resp, 'photo');
      if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_BAD_MAGIC_BYTES) throw err;
    }
  }

  // 4) sendDocument fallback for oversized original image (up to 45 MB) — skip when spoiler active
  if (!useSpoiler) {
    try {
      const dl = await downloadAndValidate(origUrl, 'photo', MAX_DOCUMENT_BYTES, fetchImpl);
      const form = new FormData();
      applyTargetAndSpoiler(form, target, false, true);
      if (caption) {
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
      }
      form.append('document', dl.blob, `${tweet.username}_${tweet.tweetId}_${photo.mediaId}.${dl.ext}`);
      const resp = await callTelegram(botToken, 'sendDocument', form, fetchImpl, true, { apiBaseUrl });
      const fid = extractFileId(resp, 'doc');
      if (fid && fileIdCache) fileIdCache.set(`doc:${photo.mediaId}`, fid);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED || err?.errorCode === ErrorCodes.MEDIA_BAD_MAGIC_BYTES) {
        throw err;
      }
    }
  }

  // 5) Final fallback: link card with original photo button
  await sendOversizedLinkCard(
    botToken,
    target,
    tweet,
    photo,
    origUrl,
    0,
    s.photoFailed,
    fetchImpl,
    lang,
    s.openPhoto,
    { useSpoiler, includeAltText, apiBaseUrl }
  );
  return 'link';
}

async function fetchOptionalThumbnailBytes(thumbnailUrl, fetchImpl) {
  if (!thumbnailUrl) return null;
  try {
    const thumbUrl = normalizePhotoUrl(thumbnailUrl, 'thumb');
    const res = await fetchWithTimeout(
      thumbUrl,
      { headers: { 'User-Agent': USER_AGENT } },
      { timeoutMs: 8000, fetchImpl }
    );
    if (!res.ok) return null;
    const cl = Number(res.headers.get('content-length') || 0);
    if (cl > MAX_THUMBNAIL_BYTES) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_THUMBNAIL_BYTES) return null;
    if (!validateMagicBytes(bytes, 'photo')) return null;
    return bytes;
  } catch (err) {
    if (err?.isBudgetExceeded) throw err;
    return null;
  }
}

function concatUint8Arrays(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function readMagicPrefix(reader, minBytes = 12, maxPrefixBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  while (total < minBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
    chunks.push(chunk);
    total += chunk.byteLength;
    if (total > maxPrefixBytes) break;
  }
  return concatUint8Arrays(chunks);
}

function buildTextFieldBytes(boundary, name, value) {
  return textEncoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`
  );
}

export async function sendSingleVideoStream(
  botToken,
  target,
  tweet,
  video,
  videoUrl,
  maxUploadBytes,
  caption,
  fetchImpl,
  {
    useSpoiler = false,
    replyMarkup = null,
    apiBaseUrl = DEFAULT_TG_API_BASE,
    includeThumbnail = true,
  } = {}
) {
  // Step 1: GET upstream MP4 and validate headers BEFORE opening Telegram POST
  const upstreamRes = await fetchWithTimeout(
    videoUrl,
    { headers: { 'User-Agent': USER_AGENT } },
    { timeoutMs: 25000, fetchImpl }
  );
  if (upstreamRes.status === 403 || upstreamRes.status === 404 || upstreamRes.status === 410) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    const err = new Error(`Video URL expired (${upstreamRes.status})`);
    err.errorCode = ErrorCodes.MEDIA_EXPIRED;
    err.expired = true;
    throw err;
  }
  if (!upstreamRes.ok) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    const err = new Error(`Video GET failed (${upstreamRes.status})`);
    err.errorCode = ErrorCodes.MEDIA_INVALID_TYPE;
    throw err;
  }
  const contentType = String(upstreamRes.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/json')) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    const err = new Error(`Unexpected content-type for video: ${contentType}`);
    err.errorCode = ErrorCodes.MEDIA_BAD_MAGIC_BYTES;
    throw err;
  }
  const contentLengthHeader = upstreamRes.headers.get('content-length');
  const videoContentLength = Number(contentLengthHeader);
  if (
    !contentLengthHeader ||
    !Number.isSafeInteger(videoContentLength) ||
    videoContentLength <= 0
  ) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    const err = new Error('Video response missing valid Content-Length header');
    err.errorCode = ErrorCodes.MEDIA_INVALID_TYPE;
    throw err;
  }
  if (videoContentLength > maxUploadBytes) {
    await upstreamRes.body?.cancel?.().catch(() => {});
    const err = new Error(`Video exceeds max upload limit (${videoContentLength} > ${maxUploadBytes})`);
    err.errorCode = ErrorCodes.MEDIA_TOO_LARGE;
    throw err;
  }
  if (!upstreamRes.body || typeof upstreamRes.body.getReader !== 'function') {
    const err = new Error('Video response body is not streamable');
    err.errorCode = ErrorCodes.MEDIA_INVALID_TYPE;
    throw err;
  }

  // Step 2: Check first 12 bytes for MP4 'ftyp' magic signature BEFORE calling Telegram
  const reader = upstreamRes.body.getReader();
  let firstBytes;
  try {
    firstBytes = await readMagicPrefix(reader, 12);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  if (!validateMagicBytes(firstBytes, 'video')) {
    await reader.cancel().catch(() => {});
    const err = new Error('Invalid magic bytes for video stream');
    err.errorCode = ErrorCodes.MEDIA_BAD_MAGIC_BYTES;
    throw err;
  }

  // Step 3: Optional thumbnail (<= 200 KB JPEG)
  let thumbBytes = null;
  if (includeThumbnail && video.thumbnailUrl) {
    thumbBytes = await fetchOptionalThumbnailBytes(video.thumbnailUrl, fetchImpl);
  }

  // Step 4: Build multipart boundaries & calculate exact totalBytes
  const uuid =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const boundary = `----twtotg${uuid}`;

  const preambleParts = [
    buildTextFieldBytes(boundary, 'chat_id', target.chatId),
    buildTextFieldBytes(boundary, 'supports_streaming', 'true'),
  ];
  if (target.threadId) {
    preambleParts.push(buildTextFieldBytes(boundary, 'message_thread_id', target.threadId));
  }
  if (useSpoiler) {
    preambleParts.push(buildTextFieldBytes(boundary, 'has_spoiler', 'true'));
  }
  if (caption) {
    preambleParts.push(buildTextFieldBytes(boundary, 'caption', caption));
    preambleParts.push(buildTextFieldBytes(boundary, 'parse_mode', 'HTML'));
  }
  if (video.width > 0) {
    preambleParts.push(buildTextFieldBytes(boundary, 'width', video.width));
  }
  if (video.height > 0) {
    preambleParts.push(buildTextFieldBytes(boundary, 'height', video.height));
  }
  if (video.duration > 0) {
    preambleParts.push(buildTextFieldBytes(boundary, 'duration', Math.round(video.duration)));
  }
  if (replyMarkup) {
    preambleParts.push(buildTextFieldBytes(boundary, 'reply_markup', JSON.stringify(replyMarkup)));
  }
  const preambleBytes = concatUint8Arrays(preambleParts);

  const thumbPartBytes = thumbBytes
    ? concatUint8Arrays([
        textEncoder.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="thumbnail"; filename="thumb.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`
        ),
        thumbBytes,
        textEncoder.encode('\r\n'),
      ])
    : new Uint8Array(0);

  const safeFilename = `${String(tweet.username || 'x').replace(/[^A-Za-z0-9_]/g, '')}_${tweet.tweetId}_${video.mediaId}.mp4`;
  const videoHeaderBytes = textEncoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="${safeFilename}"\r\nContent-Type: video/mp4\r\n\r\n`
  );
  const epilogueBytes = textEncoder.encode(`\r\n--${boundary}--\r\n`);
  const totalBytes =
    preambleBytes.byteLength +
    thumbPartBytes.byteLength +
    videoHeaderBytes.byteLength +
    videoContentLength +
    epilogueBytes.byteLength;

  const base = String(apiBaseUrl || DEFAULT_TG_API_BASE).replace(/\/+$/, '');
  const tgUrl = `${base}/bot${botToken}/sendVideo`;

  // Step 5 & 6: Stream multipart body WITHOUT buffering full video; maxAttempts = 1 (single-use stream)
  let tgRes;
  if (typeof FixedLengthStream === 'function') {
    const { readable, writable } = new FixedLengthStream(totalBytes);
    const writer = writable.getWriter();

    const pumpPromise = (async () => {
      let sentVideoBytes = 0;
      try {
        await writer.write(preambleBytes);
        if (thumbPartBytes.byteLength > 0) await writer.write(thumbPartBytes);
        await writer.write(videoHeaderBytes);
        if (firstBytes.byteLength > 0) {
          sentVideoBytes += firstBytes.byteLength;
          await writer.write(firstBytes);
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          sentVideoBytes += chunk.byteLength;
          await writer.write(chunk);
        }
        if (sentVideoBytes !== videoContentLength) {
          throw new Error(`Video stream length mismatch (${sentVideoBytes} != ${videoContentLength})`);
        }
        await writer.write(epilogueBytes);
        await writer.close();
      } catch (err) {
        await reader.cancel().catch(() => {});
        await writer.abort(err).catch(() => {});
        throw err;
      }
    })();

    const tgPromise = fetchWithTimeout(
      tgUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: readable,
      },
      { timeoutMs: STREAM_UPLOAD_TIMEOUT_MS, fetchImpl }
    ).catch(async (err) => {
      await reader.cancel().catch(() => {});
      await writer.abort(err).catch(() => {});
      throw err;
    });

    [tgRes] = await Promise.all([tgPromise, pumpPromise]);
  } else {
    // Node.js 22+ fallback for local tests
    const readable = new ReadableStream({
      async start(controller) {
        let sentVideoBytes = 0;
        try {
          controller.enqueue(preambleBytes);
          if (thumbPartBytes.byteLength > 0) controller.enqueue(thumbPartBytes);
          controller.enqueue(videoHeaderBytes);
          if (firstBytes.byteLength > 0) {
            sentVideoBytes += firstBytes.byteLength;
            controller.enqueue(firstBytes);
          }
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            sentVideoBytes += chunk.byteLength;
            controller.enqueue(chunk);
          }
          if (sentVideoBytes !== videoContentLength) {
            throw new Error(`Video stream length mismatch (${sentVideoBytes} != ${videoContentLength})`);
          }
          controller.enqueue(epilogueBytes);
          controller.close();
        } catch (err) {
          await reader.cancel().catch(() => {});
          controller.error(err);
        }
      },
      async cancel() {
        await reader.cancel().catch(() => {});
      },
    });

    tgRes = await fetchWithTimeout(
      tgUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(totalBytes),
        },
        body: readable,
        duplex: 'half',
      },
      { timeoutMs: STREAM_UPLOAD_TIMEOUT_MS, fetchImpl }
    );
  }

  const payload = await tgRes.json().catch(() => ({}));
  if (tgRes.ok && payload?.ok) return payload;
  const err = classifyTelegramError(tgRes.status, payload?.description || tgRes.statusText, 'sendVideo');
  err.message = redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken });
  if (tgRes.status === 429) {
    err.retryAfter = Number(payload?.parameters?.retry_after || 3);
  }
  throw err;
}

async function sendSingleVideoWithFallback(
  botToken,
  target,
  tweet,
  video,
  chosenUrl,
  playUrl,
  maxSeenSize,
  caption,
  fetchImpl,
  lang,
  {
    useSpoiler = false,
    includeAltText = false,
    fileIdCache = null,
    hdDownloadUrl = null,
    hdOriginalSize = 0,
    downloadUrl = null,
    apiBaseUrl = DEFAULT_TG_API_BASE,
  } = {}
) {
  const s = getStrings(lang);
  const cacheKey = `video:${video.mediaId}`;
  const cachedId = fileIdCache?.get(cacheKey);
  const hdMarkup = hdDownloadUrl
    ? { inline_keyboard: [[{ text: s.downloadHd(formatSize(hdOriginalSize)), url: hdDownloadUrl }]] }
    : null;

  if (cachedId) {
    try {
      const payload = applyTargetAndSpoiler(
        {
          video: cachedId,
          caption,
          parse_mode: 'HTML',
          supports_streaming: true,
          ...(hdMarkup ? { reply_markup: hdMarkup } : {}),
        },
        target,
        useSpoiler
      );
      await callTelegram(botToken, 'sendVideo', payload, fetchImpl, false, { apiBaseUrl });
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }
  }

  if (chosenUrl) {
    try {
      const payload = applyTargetAndSpoiler(
        {
          video: chosenUrl,
          caption,
          parse_mode: 'HTML',
          supports_streaming: true,
          ...(hdMarkup ? { reply_markup: hdMarkup } : {}),
        },
        target,
        useSpoiler
      );
      if (video.width > 0) payload.width = video.width;
      if (video.height > 0) payload.height = video.height;
      if (video.duration > 0) payload.duration = Math.round(video.duration);
      if (video.thumbnailUrl) payload.thumbnail = normalizePhotoUrl(video.thumbnailUrl, 'thumb');

      const resp = await callTelegram(botToken, 'sendVideo', payload, fetchImpl, false, { apiBaseUrl });
      const fid = extractFileId(resp, 'video');
      if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }
  }

  await sendOversizedLinkCard(
    botToken,
    target,
    tweet,
    video,
    playUrl,
    maxSeenSize,
    s.videoTooBig,
    fetchImpl,
    lang,
    null,
    { useSpoiler, includeAltText, downloadUrl, apiBaseUrl }
  );
  return 'link';
}

async function deliverTweetToChat(
  targetKey,
  tweet,
  pendingMedia,
  botToken,
  {
    fetchImpl,
    sendAsDoc,
    lang,
    sendDelayMs = 0,
    lastSendRef = { at: 0 },
    useSpoiler = false,
    includeAltText = false,
    fileIdCache = null,
    videoConfig = { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
    runContext = null,
    workerPublicUrl = '',
    env = {},
    budget = null,
    apiBaseUrl = DEFAULT_TG_API_BASE,
  }
) {
  const target = parseRecipientTarget(targetKey);
  const delivered = {};
  const failed = [];
  const deferredMediaIds = [];
  const s = getStrings(lang);

  const vMode = videoConfig?.mode === 'eco' || videoConfig?.mode === 'off' ? videoConfig.mode : 'best';
  const maxUploadMb = Math.min(45, Math.max(20, Number(videoConfig?.maxUploadMb) || 40));
  const maxUploadBytes = vMode === 'off' ? MAX_URL_VIDEO_BYTES : maxUploadMb * 1024 * 1024;
  const dlTtlDays = Math.max(1, Math.min(30, Number(env?.DOWNLOAD_LINK_TTL_DAYS) || 7));

  const buildDlUrl = async (videoItem, rawVideoUrl) => {
    if (!workerPublicUrl || !rawVideoUrl) return null;
    return signDownloadUrl({
      workerPublicUrl,
      videoUrl: rawVideoUrl,
      tweetId: tweet.tweetId,
      username: tweet.authorUsername || tweet.username,
      mediaId: videoItem.mediaId,
      ttlDays: dlTtlDays,
      env,
    });
  };

  const spoilerDocNote = useSpoiler && sendAsDoc && pendingMedia.some((m) => m.type === 'photo')
    ? s.spoilerDocSkipped
    : '';

  const pace = async () => {
    if (sendDelayMs <= 0 || !lastSendRef.at) return;
    const elapsed = Date.now() - lastSendRef.at;
    if (elapsed < sendDelayMs) {
      await sleep(sendDelayMs - elapsed);
    }
  };
  const markSentTime = () => {
    lastSendRef.at = Date.now();
  };

  const photos = pendingMedia.filter((m) => m.type === 'photo');
  const voiceLinkItems = pendingMedia.filter((m) => m.type === 'voice' && m.isLinkOnly);
  const voiceVideoItems = pendingMedia.filter((m) => m.type === 'voice' && !m.isLinkOnly);
  const videos = [...pendingMedia.filter((m) => m.type === 'video'), ...voiceVideoItems];
  const gifs = pendingMedia.filter((m) => m.type === 'gif');
  const textItems = pendingMedia.filter((m) => m.type === 'text');

  // 3-Tier Lazy Probe for videos (v0.9.0)
  const readyVideos = [];
  const streamVideos = [];
  const oversizedVideos = [];
  for (const v of videos) {
    const candidates = videoCandidates(v);
    const playUrl = candidates[0]?.url || v.url;
    const cachedVideoId = fileIdCache?.get(`video:${v.mediaId}`);

    if (cachedVideoId) {
      readyVideos.push({
        media: v,
        chosenUrl: null,
        playUrl,
        maxSeenSize: 0,
        hdOriginalUrl: null,
        hdOriginalSize: 0,
        probedCandidates: [],
      });
      continue;
    }

    let chosenUrl = null;
    let chosenSize = 0;
    let chosenIsStream = false;
    let zeroLengthUrl = null;
    let maxSeenSize = 0;
    let highestSkippedSize = 0;
    let expired = false;
    let skippedHigher = false;
    let nextProbeIdx = 0;

    if (vMode === 'best') {
      // Lazy probe: stop at the FIRST (highest-bitrate) variant <= maxUploadBytes
      for (let idx = 0; idx < Math.min(candidates.length, 5); idx++) {
        nextProbeIdx = idx + 1;
        const cand = candidates[idx];
        const info = await probeMedia(cand.url, fetchImpl);
        if (info.expired) {
          expired = true;
          break;
        }
        if (info.contentLength > 0) {
          maxSeenSize = Math.max(maxSeenSize, info.contentLength);
          if (info.contentLength <= maxUploadBytes) {
            chosenUrl = cand.url;
            chosenSize = info.contentLength;
            chosenIsStream = info.contentLength > MAX_URL_VIDEO_BYTES;
            break;
          }
          if (idx === 0) {
            skippedHigher = true;
            highestSkippedSize = info.contentLength;
          }
        } else if (info.ok && !zeroLengthUrl) {
          zeroLengthUrl = cand.url;
        }
      }
    } else if (vMode === 'eco') {
      // Prefer <= 19 MB URL variant first; fall back to streaming 19..maxUploadBytes
      let streamCandidate = null;
      for (let idx = 0; idx < Math.min(candidates.length, 5); idx++) {
        nextProbeIdx = idx + 1;
        const cand = candidates[idx];
        const info = await probeMedia(cand.url, fetchImpl);
        if (info.expired) {
          expired = true;
          break;
        }
        if (info.contentLength > 0) {
          maxSeenSize = Math.max(maxSeenSize, info.contentLength);
          if (info.contentLength <= MAX_URL_VIDEO_BYTES) {
            chosenUrl = cand.url;
            chosenSize = info.contentLength;
            chosenIsStream = false;
            if (idx > 0 && highestSkippedSize > 0) skippedHigher = true;
            break;
          }
          if (info.contentLength <= maxUploadBytes && !streamCandidate) {
            streamCandidate = { url: cand.url, size: info.contentLength, skipped: idx > 0 && highestSkippedSize > 0 };
          }
          if (idx === 0) highestSkippedSize = info.contentLength;
        } else if (info.ok && !zeroLengthUrl) {
          zeroLengthUrl = cand.url;
        }
      }
      if (!chosenUrl && !zeroLengthUrl && streamCandidate) {
        chosenUrl = streamCandidate.url;
        chosenSize = streamCandidate.size;
        chosenIsStream = true;
        skippedHigher = streamCandidate.skipped;
      }
    } else {
      // mode === 'off': URL-only <= 19 MB (v0.8.0 behavior)
      for (let idx = 0; idx < Math.min(candidates.length, 5); idx++) {
        nextProbeIdx = idx + 1;
        const cand = candidates[idx];
        const info = await probeMedia(cand.url, fetchImpl);
        if (info.expired) {
          expired = true;
          break;
        }
        if (info.contentLength > 0 && info.contentLength <= MAX_URL_VIDEO_BYTES) {
          chosenUrl = cand.url;
          chosenSize = info.contentLength;
          break;
        }
        if (info.ok && info.contentLength === 0 && !zeroLengthUrl) {
          zeroLengthUrl = cand.url;
        }
        maxSeenSize = Math.max(maxSeenSize, info.contentLength || 0);
      }
    }

    if (expired) {
      failed.push({ mediaId: v.mediaId, errorCode: ErrorCodes.MEDIA_EXPIRED, error: 'Video URL expired' });
    } else if (chosenIsStream && chosenUrl) {
      streamVideos.push({
        media: v,
        chosenUrl,
        chosenSize,
        playUrl,
        maxSeenSize,
        hdOriginalUrl: skippedHigher ? playUrl : null,
        hdOriginalSize: skippedHigher ? highestSkippedSize : 0,
        remainingCandidates: candidates.slice(nextProbeIdx),
      });
    } else if (chosenUrl || zeroLengthUrl) {
      readyVideos.push({
        media: v,
        chosenUrl: chosenUrl || zeroLengthUrl,
        playUrl,
        maxSeenSize,
        hdOriginalUrl: skippedHigher ? playUrl : null,
        hdOriginalSize: skippedHigher ? highestSkippedSize : 0,
      });
    } else {
      oversizedVideos.push({ media: v, playUrl, maxSeenSize });
    }
  }

  let mainCaptionSent = false;
  const groupItems = [
    ...photos.map((p) => ({ kind: 'photo', media: p })),
    ...readyVideos.map((v) => ({ kind: 'video', ...v })),
  ];

  // 1) Photos + URL-ready videos (single or mixed album chunks of up to 10)
  if (groupItems.length === 1) {
    const item = groupItems[0];
    const caption = buildCaption(tweet, spoilerDocNote, new Set([item.media.type]), lang, { includeAltText });
    try {
      await pace();
      if (item.kind === 'photo') {
        delivered[item.media.mediaId] = await sendSinglePhotoWithFallback(
          botToken,
          target,
          tweet,
          item.media,
          caption,
          fetchImpl,
          lang,
          { sendAsDoc, useSpoiler, includeAltText, fileIdCache, apiBaseUrl }
        );
      } else {
        const hdDownloadUrl = item.hdOriginalUrl ? await buildDlUrl(item.media, item.hdOriginalUrl) : null;
        const downloadUrl = await buildDlUrl(item.media, item.playUrl);
        delivered[item.media.mediaId] = await sendSingleVideoWithFallback(
          botToken,
          target,
          tweet,
          item.media,
          item.chosenUrl,
          item.playUrl,
          item.maxSeenSize,
          caption,
          fetchImpl,
          lang,
          {
            useSpoiler,
            includeAltText,
            fileIdCache,
            hdDownloadUrl,
            hdOriginalSize: item.hdOriginalSize,
            downloadUrl,
            apiBaseUrl,
          }
        );
      }
      markSentTime();
      mainCaptionSent = true;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      failed.push({
        mediaId: item.media.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
        error: redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken }),
      });
    }
  } else if (groupItems.length > 1) {
    const groupTypes = new Set(groupItems.map((i) => i.media.type));
    const caption = buildCaption(tweet, spoilerDocNote, groupTypes, lang, { includeAltText });

    for (let i = 0; i < groupItems.length; i += 10) {
      const chunk = groupItems.slice(i, i + 10);
      const buildPayload = (forceLarge, useCached = true) =>
        chunk.map((item, idx) => {
          const cap = !mainCaptionSent && idx === 0 ? { caption, parse_mode: 'HTML' } : {};
          const spoiler = useSpoiler ? { has_spoiler: true } : {};
          if (item.kind === 'photo') {
            const cached = useCached ? fileIdCache?.get(`photo:${item.media.mediaId}`) : null;
            const size = forceLarge || needsPhotoDownscale(item.media) ? 'large' : 'orig';
            return { type: 'photo', media: cached || normalizePhotoUrl(item.media.url, size), ...spoiler, ...cap };
          }
          const cached = useCached ? fileIdCache?.get(`video:${item.media.mediaId}`) : null;
          const entry = { type: 'video', media: cached || item.chosenUrl, supports_streaming: true, ...spoiler, ...cap };
          if (item.media.width > 0) entry.width = item.media.width;
          if (item.media.height > 0) entry.height = item.media.height;
          if (item.media.duration > 0) entry.duration = Math.round(item.media.duration);
          return entry;
        });

      const cacheGroupFileIds = (resp) => {
        const list = resp?.result;
        if (!Array.isArray(list) || !fileIdCache) return;
        for (let idx = 0; idx < list.length && idx < chunk.length; idx++) {
          const msg = list[idx];
          const item = chunk[idx];
          if (item.kind === 'photo' && Array.isArray(msg?.photo) && msg.photo.length) {
            const fid = msg.photo[msg.photo.length - 1]?.file_id;
            if (fid) fileIdCache.set(`photo:${item.media.mediaId}`, fid);
          } else if (item.kind === 'video' && msg?.video?.file_id) {
            fileIdCache.set(`video:${item.media.mediaId}`, msg.video.file_id);
          }
        }
      };

      try {
        await pace();
        const grpPayload = applyTargetAndSpoiler({ media: buildPayload(false, true) }, target, false);
        const resp = await callTelegram(botToken, 'sendMediaGroup', grpPayload, fetchImpl, false, { apiBaseUrl });
        cacheGroupFileIds(resp);
        markSentTime();
        for (const item of chunk) delivered[item.media.mediaId] = 'sent';
        mainCaptionSent = true;
      } catch (err) {
        if (isCriticalOrStopError(err)) throw err;
        // Retry group with large photo URLs
        let groupOk = false;
        try {
          await pace();
          const grpPayload = applyTargetAndSpoiler({ media: buildPayload(true, false) }, target, false);
          const resp = await callTelegram(botToken, 'sendMediaGroup', grpPayload, fetchImpl, false, { apiBaseUrl });
          cacheGroupFileIds(resp);
          markSentTime();
          for (const item of chunk) delivered[item.media.mediaId] = 'sent';
          mainCaptionSent = true;
          groupOk = true;
        } catch (retryErr) {
          if (isCriticalOrStopError(retryErr)) throw retryErr;
        }

        // Fallback: send items individually so healthy items are not lost
        if (!groupOk) {
          for (let idx = 0; idx < chunk.length; idx++) {
            const item = chunk[idx];
            const itemCaption = !mainCaptionSent && idx === 0 ? caption : '';
            try {
              await pace();
              if (item.kind === 'photo') {
                delivered[item.media.mediaId] = await sendSinglePhotoWithFallback(
                  botToken,
                  target,
                  tweet,
                  item.media,
                  itemCaption,
                  fetchImpl,
                  lang,
                  { sendAsDoc, useSpoiler, includeAltText, fileIdCache, apiBaseUrl }
                );
              } else {
                const hdDownloadUrl = item.hdOriginalUrl ? await buildDlUrl(item.media, item.hdOriginalUrl) : null;
                const downloadUrl = await buildDlUrl(item.media, item.playUrl);
                delivered[item.media.mediaId] = await sendSingleVideoWithFallback(
                  botToken,
                  target,
                  tweet,
                  item.media,
                  item.chosenUrl,
                  item.playUrl,
                  item.maxSeenSize,
                  itemCaption,
                  fetchImpl,
                  lang,
                  {
                    useSpoiler,
                    includeAltText,
                    fileIdCache,
                    hdDownloadUrl,
                    hdOriginalSize: item.hdOriginalSize,
                    downloadUrl,
                    apiBaseUrl,
                  }
                );
              }
              markSentTime();
              if (itemCaption) mainCaptionSent = true;
            } catch (singleErr) {
              if (isCriticalOrStopError(singleErr)) throw singleErr;
              failed.push({
                mediaId: item.media.mediaId,
                errorCode: singleErr?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
                error: redactSecrets(singleErr.message, { TELEGRAM_BOT_TOKEN: botToken }),
              });
            }
          }
        }
      }
    }
  }

  // 1b) Tier 2 Streaming Multipart videos (19..40/45 MB)
  for (const sv of streamVideos) {
    const caption = mainCaptionSent
      ? `🎬 @${escapeHtml(tweet.username)} · <a href="${escapeHtml(tweet.url)}">${s.viewShort}</a>`
      : buildCaption(tweet, '', new Set(['video']), lang, { includeAltText });
    const cacheKey = `video:${sv.media.mediaId}`;
    const cachedId = fileIdCache?.get(cacheKey);
    const hdDownloadUrl = sv.hdOriginalUrl ? await buildDlUrl(sv.media, sv.hdOriginalUrl) : null;
    const hdMarkup = hdDownloadUrl
      ? { inline_keyboard: [[{ text: s.downloadHd(formatSize(sv.hdOriginalSize)), url: hdDownloadUrl }]] }
      : null;

    // Fast reuse if already uploaded to an earlier recipient chat
    if (cachedId) {
      try {
        await pace();
        const payload = applyTargetAndSpoiler(
          {
            video: cachedId,
            caption,
            parse_mode: 'HTML',
            supports_streaming: true,
            ...(hdMarkup ? { reply_markup: hdMarkup } : {}),
          },
          target,
          useSpoiler
        );
        await callTelegram(botToken, 'sendVideo', payload, fetchImpl, false, { apiBaseUrl });
        markSentTime();
        delivered[sv.media.mediaId] = 'sent';
        mainCaptionSent = true;
        continue;
      } catch (err) {
        if (isCriticalOrStopError(err)) throw err;
      }
    }

    // Defer cleanly (WITHOUT failing or incrementing retry_count/DLQ) if run cap or budget reached
    const capReached =
      runContext &&
      Number.isFinite(runContext.maxLargeVideoUploads) &&
      runContext.largeVideoUploads >= runContext.maxLargeVideoUploads;
    const lowBudget = budget && !budget.canSpend(3);
    if (capReached || lowBudget) {
      deferredMediaIds.push(sv.media.mediaId);
      continue;
    }

    if (runContext) runContext.largeVideoUploads++;
    try {
      await pace();
      const resp = await sendSingleVideoStream(
        botToken,
        target,
        tweet,
        sv.media,
        sv.chosenUrl,
        maxUploadBytes,
        caption,
        fetchImpl,
        {
          useSpoiler,
          replyMarkup: hdMarkup,
          apiBaseUrl,
          includeThumbnail: !budget || budget.canSpend(2),
        }
      );
      const fid = extractFileId(resp, 'video');
      if (fid && fileIdCache) fileIdCache.set(cacheKey, fid);
      markSentTime();
      delivered[sv.media.mediaId] = 'sent';
      mainCaptionSent = true;
      continue;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED) {
        failed.push({ mediaId: sv.media.mediaId, errorCode: ErrorCodes.MEDIA_EXPIRED, error: 'Video URL expired' });
        continue;
      }
      // Fallback: probe remaining smaller variants for <= 19 MB URL send
      let smallUrl = null;
      for (const cand of (sv.remainingCandidates || []).slice(0, 3)) {
        if (budget && !budget.canSpend(2)) break;
        const info = await probeMedia(cand.url, fetchImpl);
        if (info.contentLength > 0 && info.contentLength <= MAX_URL_VIDEO_BYTES) {
          smallUrl = cand.url;
          break;
        }
      }
      const downloadUrl = await buildDlUrl(sv.media, sv.playUrl);
      try {
        await pace();
        delivered[sv.media.mediaId] = await sendSingleVideoWithFallback(
          botToken,
          target,
          tweet,
          sv.media,
          smallUrl,
          sv.playUrl,
          sv.maxSeenSize,
          caption,
          fetchImpl,
          lang,
          {
            useSpoiler,
            includeAltText,
            fileIdCache,
            hdDownloadUrl: smallUrl ? hdDownloadUrl : null,
            hdOriginalSize: sv.hdOriginalSize,
            downloadUrl,
            apiBaseUrl,
          }
        );
        markSentTime();
        mainCaptionSent = true;
      } catch (fbErr) {
        if (isCriticalOrStopError(fbErr)) throw fbErr;
        failed.push({
          mediaId: sv.media.mediaId,
          errorCode: fbErr?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
          error: redactSecrets(fbErr.message, { TELEGRAM_BOT_TOKEN: botToken }),
        });
      }
    }
  }

  // Optional uncompressed original photo documents (SKIP when spoiler mode is ON for sensitive tweets!)
  if (sendAsDoc && !useSpoiler && photos.length) {
    for (const p of photos) {
      if (!delivered[p.mediaId]) continue;
      try {
        await pace();
        await sendOrigPhotoDocument(botToken, target, tweet, p, fetchImpl, lang, fileIdCache, apiBaseUrl);
        markSentTime();
      } catch (err) {
        if (isCriticalOrStopError(err)) throw err;
        console.warn(
          `sendDocument skipped ${tweet.tweetId}/${p.mediaId}:`,
          redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken })
        );
      }
    }
  }

  // 2) Oversized videos -> link card with Play + Download MP4 buttons
  for (const ov of oversizedVideos) {
    try {
      const downloadUrl = await buildDlUrl(ov.media, ov.playUrl);
      await pace();
      await sendOversizedLinkCard(
        botToken,
        target,
        tweet,
        ov.media,
        ov.playUrl,
        ov.maxSeenSize,
        s.videoTooBig,
        fetchImpl,
        lang,
        null,
        { useSpoiler, includeAltText, downloadUrl, apiBaseUrl }
      );
      markSentTime();
      delivered[ov.media.mediaId] = 'link';
      mainCaptionSent = true;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      failed.push({
        mediaId: ov.media.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
        error: redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken }),
      });
    }
  }

  // 3) GIFs -> sendAnimation (with file_id reuse), fallback FormData, fallback link card
  for (const g of gifs) {
    const playUrl = videoCandidates(g)[0]?.url || g.url;
    const caption = mainCaptionSent
      ? `🎞️ @${escapeHtml(tweet.username)} · <a href="${escapeHtml(tweet.url)}">${s.viewShort}</a>`
      : buildCaption(tweet, '', new Set(['gif']), lang, { includeAltText });
    const gifCacheKey = `gif:${g.mediaId}`;
    const cachedGif = fileIdCache?.get(gifCacheKey);

    try {
      await pace();
      const payload = applyTargetAndSpoiler(
        { animation: cachedGif || playUrl, caption, parse_mode: 'HTML' },
        target,
        useSpoiler
      );
      if (!cachedGif) {
        if (g.width > 0) payload.width = g.width;
        if (g.height > 0) payload.height = g.height;
        if (g.duration > 0) payload.duration = Math.round(g.duration);
        if (g.thumbnailUrl) payload.thumbnail = normalizePhotoUrl(g.thumbnailUrl, 'thumb');
      }

      const resp = await callTelegram(botToken, 'sendAnimation', payload, fetchImpl, false, { apiBaseUrl });
      const fid = extractFileId(resp, 'gif');
      if (fid && fileIdCache) fileIdCache.set(gifCacheKey, fid);
      markSentTime();
      delivered[g.mediaId] = 'sent';
      mainCaptionSent = true;
      continue;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }

    // Fallback: FormData upload GIF MP4 (<= 19 MB)
    try {
      const dl = await downloadAndValidate(playUrl, 'gif', MAX_URL_VIDEO_BYTES, fetchImpl);
      const form = new FormData();
      applyTargetAndSpoiler(form, target, useSpoiler, true);
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('animation', dl.blob, `${tweet.username}_${tweet.tweetId}_${g.mediaId}.mp4`);
      await pace();
      const resp = await callTelegram(botToken, 'sendAnimation', form, fetchImpl, true, { apiBaseUrl });
      const fid = extractFileId(resp, 'gif');
      if (fid && fileIdCache) fileIdCache.set(gifCacheKey, fid);
      markSentTime();
      delivered[g.mediaId] = 'sent';
      mainCaptionSent = true;
      continue;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED) {
        failed.push({ mediaId: g.mediaId, errorCode: ErrorCodes.MEDIA_EXPIRED, error: 'GIF URL expired' });
        continue;
      }
    }

    try {
      const downloadUrl = await buildDlUrl(g, playUrl);
      await pace();
      await sendOversizedLinkCard(
        botToken,
        target,
        tweet,
        g,
        playUrl,
        0,
        s.gifFailed,
        fetchImpl,
        lang,
        null,
        { useSpoiler, includeAltText, downloadUrl, apiBaseUrl }
      );
      markSentTime();
      delivered[g.mediaId] = 'link';
      mainCaptionSent = true;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      failed.push({
        mediaId: g.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
        error: redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken }),
      });
    }
  }

  // 4) Voice / X Space link-only cards -> sendMessage with inline Listen on X button
  for (const vi of voiceLinkItems) {
    try {
      await pace();
      const listenUrl = vi.url || tweet.url;
      const caption = buildCaption(tweet, `🎙 ${s.voiceLabel}`, new Set(['voice']), lang, { includeAltText });
      const payload = {
        chat_id: target.chatId,
        text: caption,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [[{ text: s.listenOnX, url: listenUrl }]],
        },
      };
      if (target.threadId) payload.message_thread_id = target.threadId;
      await callTelegram(botToken, 'sendMessage', payload, fetchImpl, false, { apiBaseUrl });
      markSentTime();
      delivered[vi.mediaId] = 'link';
      mainCaptionSent = true;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      failed.push({
        mediaId: vi.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
        error: redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken }),
      });
    }
  }

  // 5) Text-only tweets -> sendMessage (<= 4096 chars + <tg-spoiler> when sensitiveMode='on')
  for (const ti of textItems) {
    try {
      await pace();
      const textMsg = buildTextPostMessage(tweet, {
        language: lang,
        sensitiveMode: useSpoiler ? 'on' : 'off',
      });
      const payload = {
        chat_id: target.chatId,
        text: textMsg,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      };
      if (target.threadId) payload.message_thread_id = target.threadId;
      await callTelegram(botToken, 'sendMessage', payload, fetchImpl, false, { apiBaseUrl });
      markSentTime();
      delivered[ti.mediaId] = 'sent';
      mainCaptionSent = true;
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      failed.push({
        mediaId: ti.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_MEDIA,
        error: redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken }),
      });
    }
  }

  return { delivered, failed, deferred: deferredMediaIds.length > 0, deferredMediaIds };
}

export async function deliverTweet(
  tweet,
  pendingByChatOrList,
  env,
  {
    dryRun = false,
    fetchImpl = fetch,
    sendAsDocument = undefined,
    language = undefined,
    recipients = undefined,
    sendDelayMs = undefined,
    refreshTweetFn = null,
    sensitiveMode = 'off',
    includeAltText = false,
    lastSendRef = { at: 0 },
    fileIdCache = new Map(),
    videoConfig = { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
    runContext = null,
    workerPublicUrl = '',
    budget = null,
  } = {}
) {
  const delivered = {};
  const failed = [];
  const deliveredByChat = {};
  const failedByChat = {};
  const disabledChats = [];
  const deferredSet = new Set();
  let rateLimited = null;
  let authError = null;
  const apiBaseUrl = getTelegramApiBaseUrl(env);

  const isMap = pendingByChatOrList && !Array.isArray(pendingByChatOrList) && typeof pendingByChatOrList === 'object';
  const targetChats = isMap
    ? Object.keys(pendingByChatOrList)
    : Array.isArray(recipients) && recipients.length
      ? recipients
      : [String(env.TELEGRAM_CHAT_ID || '').trim()].filter(Boolean);

  const getItemsForChat = (cid) => (isMap ? pendingByChatOrList[cid] || [] : pendingByChatOrList || []);

  if (dryRun) {
    for (const cid of targetChats) {
      const items = getItemsForChat(cid);
      if (!items.length) continue;
      deliveredByChat[cid] = {};
      for (const m of items) {
        delivered[m.mediaId] = 'sent';
        deliveredByChat[cid][m.mediaId] = 'sent';
      }
    }
    return {
      delivered,
      failed,
      deliveredByChat,
      failedByChat,
      disabledChats,
      rateLimited,
      authError,
      deferred: false,
      deferredMediaIds: [],
    };
  }

  const botToken = env.TELEGRAM_BOT_TOKEN;
  const sendAsDoc =
    typeof sendAsDocument === 'boolean'
      ? sendAsDocument
      : String(env.SEND_AS_DOCUMENT || 'false').toLowerCase() === 'true';
  const lang =
    language === 'vi' || language === 'en'
      ? language
      : String(env.BOT_LANGUAGE || 'en').trim().toLowerCase() === 'vi'
        ? 'vi'
        : 'en';
  const delayMs =
    typeof sendDelayMs === 'number'
      ? sendDelayMs
      : Number(env.SEND_DELAY_MS ?? 1200) || 0;
  const useSpoiler = sensitiveMode === 'on' && Boolean(tweet?.isSensitive);

  let currentTweet = tweet;
  let refreshedOnce = false;
  const failedSet = new Set();

  for (const chatId of targetChats) {
    let items = getItemsForChat(chatId);
    if (!items.length) continue;

    let res;
    try {
      res = await deliverTweetToChat(chatId, currentTweet, items, botToken, {
        fetchImpl,
        sendAsDoc,
        lang,
        sendDelayMs: delayMs,
        lastSendRef,
        useSpoiler,
        includeAltText,
        fileIdCache,
        videoConfig,
        runContext,
        workerPublicUrl,
        env,
        budget,
        apiBaseUrl,
      });

      // Refresh expired media URL once via Pipeline B and retry expired items
      const expiredIds = res.failed.filter((f) => f.errorCode === ErrorCodes.MEDIA_EXPIRED).map((f) => f.mediaId);
      if (expiredIds.length && refreshTweetFn && !refreshedOnce) {
        refreshedOnce = true;
        const freshTweet = await refreshTweetFn();
        if (freshTweet) {
          currentTweet = freshTweet;
          const retryItems = freshTweet.media.filter((m) => expiredIds.includes(m.mediaId));
          if (retryItems.length) {
            const retryRes = await deliverTweetToChat(chatId, currentTweet, retryItems, botToken, {
              fetchImpl,
              sendAsDoc,
              lang,
              sendDelayMs: delayMs,
              lastSendRef,
              useSpoiler,
              includeAltText,
              fileIdCache,
              videoConfig,
              runContext,
              workerPublicUrl,
              env,
              budget,
              apiBaseUrl,
            });
            Object.assign(res.delivered, retryRes.delivered);
            for (const dId of retryRes.deferredMediaIds || []) res.deferredMediaIds.push(dId);
            const stillRemaining = res.failed.filter((f) => !expiredIds.includes(f.mediaId));
            res.failed = [...stillRemaining, ...retryRes.failed];
          }
        }
      }
    } catch (err) {
      if (err?.errorCode === ErrorCodes.TG_401_UNAUTHORIZED) {
        authError = err;
        for (const m of items) failedSet.add(m.mediaId);
        failedByChat[chatId] = items.map((m) => ({
          mediaId: m.mediaId,
          errorCode: err.errorCode,
          error: redactSecrets(err.message, env),
        }));
        break;
      }
      if (isPermanentChatError(err)) {
        disabledChats.push({
          chatId,
          errorCode: err.errorCode,
          error: redactSecrets(err.message, env),
        });
        continue;
      }
      if (err?.errorCode === ErrorCodes.TG_429) {
        rateLimited = { retryAfter: Number(err.retryAfter || 30) };
        failedByChat[chatId] = items.map((m) => ({
          mediaId: m.mediaId,
          errorCode: err.errorCode,
          error: redactSecrets(err.message, env),
        }));
        for (const m of items) failedSet.add(m.mediaId);
        break;
      }
      if (err?.isBudgetExceeded) {
        failedByChat[chatId] = items.map((m) => ({
          mediaId: m.mediaId,
          errorCode: err.errorCode,
          error: err.message,
        }));
        for (const m of items) failedSet.add(m.mediaId);
        throw err;
      }
      failedByChat[chatId] = items.map((m) => ({
        mediaId: m.mediaId,
        errorCode: err?.errorCode || ErrorCodes.TG_400_BAD_REQUEST,
        error: redactSecrets(err.message, env),
      }));
      for (const m of items) failedSet.add(m.mediaId);
      continue;
    }

    if (Object.keys(res.delivered).length) {
      deliveredByChat[chatId] = res.delivered;
      for (const [mid, st] of Object.entries(res.delivered)) {
        if (!delivered[mid]) delivered[mid] = st;
      }
    }
    if (res.failed.length) {
      failedByChat[chatId] = res.failed;
      for (const f of res.failed) failedSet.add(f.mediaId);
    }
    for (const dId of res.deferredMediaIds || []) {
      deferredSet.add(dId);
    }
  }

  for (const mid of failedSet) {
    failed.push(mid);
  }
  const deferredMediaIds = Array.from(deferredSet);
  return {
    delivered,
    failed,
    deliveredByChat,
    failedByChat,
    disabledChats,
    rateLimited,
    authError,
    deferred: deferredMediaIds.length > 0,
    deferredMediaIds,
  };
}
