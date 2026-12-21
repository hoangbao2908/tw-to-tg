import { normalizePhotoUrl, probeMedia, videoCandidates } from './fx.js';
import { ErrorCodes, computeBackoffMs, fetchWithTimeout, sleep } from './retry.js';
import { redactSecrets } from './security.js';

const MAX_CAPTION_LEN = 1024;
const MAX_URL_VIDEO_BYTES = 19 * 1024 * 1024; // Telegram URL-fetch limit is ~20 MB
const MAX_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024; // Telegram sendPhoto upload limit
const MAX_DOCUMENT_BYTES = 45 * 1024 * 1024;
const MAX_INLINE_RETRY_AFTER_SEC = 10;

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
    openOnX: '🔗 Open on X',
    openPhoto: '🖼️ Open original photo',
    originalDoc: '📎 Original uncompressed file',
    videoTooBig: 'Video exceeds Telegram Bot direct fetch limit. Tap below to play the original.',
    gifFailed: 'Could not send GIF directly. Tap below to view.',
    photoFailed: 'Could not send photo directly. Tap below to view the original.',
  },
  vi: {
    repostedFrom: 'đăng lại từ',
    viewOriginal: 'Xem bài gốc trên X',
    viewShort: 'Xem bài gốc',
    playFullVideo: '▶️ Xem video đầy đủ',
    openOnX: '🔗 Mở trên X',
    openPhoto: '🖼️ Mở ảnh gốc',
    originalDoc: '📎 File gốc không nén',
    videoTooBig: 'Video vượt giới hạn tải trực tiếp của Telegram Bot. Nhấn nút bên dưới để xem bản gốc.',
    gifFailed: 'Không gửi được GIF trực tiếp. Nhấn nút bên dưới để xem.',
    photoFailed: 'Không gửi được ảnh trực tiếp. Nhấn nút bên dưới để xem ảnh gốc.',
  },
};

function getStrings(language) {
  return STRINGS[language === 'vi' ? 'vi' : 'en'];
}

export function buildCaption(tweet, note = '', mediaTypes = null, language = 'en') {
  const s = getStrings(language);
  const types = mediaTypes || new Set(tweet.media.map((m) => m.type));
  let icon = '📦';
  if (types.size === 1) {
    if (types.has('photo')) icon = '📸';
    else if (types.has('video')) icon = '🎬';
    else if (types.has('gif')) icon = '🎞️';
  }

  const ts = formatDate(tweet.createdTimestamp);
  let header = `${icon} <b>@${escapeHtml(tweet.username)}</b>${ts ? ` · ${ts}` : ''}`;
  if (tweet.isRepost && tweet.authorUsername.toLowerCase() !== tweet.username.toLowerCase()) {
    header += `\n🔁 ${s.repostedFrom} <b>@${escapeHtml(tweet.authorUsername)}</b>`;
  }

  const footer = `<a href="${escapeHtml(tweet.url)}">🔗 ${s.viewOriginal}</a>`;
  const noteBlock = note ? `\n\n${note}` : '';
  const rawBody = String(tweet.text || '').trim();

  const compose = (body) => {
    const bodyBlock = body ? `\n\n${escapeHtml(body)}` : '';
    return `${header}${bodyBlock}${noteBlock}\n\n${footer}`;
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
  { maxAttempts = 3, baseDelayMs = 400, timeoutMs = 25000 } = {}
) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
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

async function sendOversizedLinkCard(
  botToken,
  chatId,
  tweet,
  media,
  playUrl,
  sizeBytes,
  reason,
  fetchImpl,
  language = 'en',
  buttonLabelOverride = null
) {
  const s = getStrings(language);
  const facts = [formatSize(sizeBytes), media.duration ? `${Math.round(media.duration)}s` : ''].filter(Boolean);
  const note = `${facts.length ? `📦 ${facts.join(' · ')}\n` : ''}⚠️ ${escapeHtml(reason)}`;
  const caption = buildCaption(tweet, note, new Set([media.type]), language);
  const keyboard = [];
  if (playUrl) {
    const label = buttonLabelOverride || `${s.playFullVideo}${sizeBytes ? ` (${formatSize(sizeBytes)})` : ''}`;
    keyboard.push([{ text: label, url: playUrl }]);
  }
  keyboard.push([{ text: s.openOnX, url: tweet.url }]);

  if (media.thumbnailUrl) {
    try {
      return await callTelegram(
        botToken,
        'sendPhoto',
        {
          chat_id: chatId,
          photo: normalizePhotoUrl(media.thumbnailUrl, 'large'),
          caption,
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: keyboard },
        },
        fetchImpl
      );
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      // fall through to sendMessage without thumbnail
    }
  }

  return callTelegram(
    botToken,
    'sendMessage',
    {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: keyboard },
      disable_web_page_preview: true,
    },
    fetchImpl
  );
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

async function sendOrigPhotoDocument(botToken, chatId, tweet, media, fetchImpl, language = 'en') {
  const s = getStrings(language);
  const origUrl = normalizePhotoUrl(media.url, 'orig');
  const dl = await downloadAndValidate(origUrl, 'photo', MAX_DOCUMENT_BYTES, fetchImpl);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', `${s.originalDoc} — @${tweet.username}`);
  form.append('document', dl.blob, `${tweet.username}_${tweet.tweetId}_${media.mediaId}.${dl.ext}`);
  await callTelegram(botToken, 'sendDocument', form, fetchImpl, true);
}

async function sendSinglePhotoWithFallback(
  botToken,
  chatId,
  tweet,
  photo,
  caption,
  fetchImpl,
  lang,
  { sendAsDoc = false } = {}
) {
  const s = getStrings(lang);
  const origUrl = normalizePhotoUrl(photo.url, 'orig');
  const largeUrl = normalizePhotoUrl(photo.url, 'large');
  const primaryUrl = needsPhotoDownscale(photo) ? largeUrl : origUrl;

  if (needsPhotoDownscale(photo) && !sendAsDoc) {
    console.warn(`Photo ${tweet.tweetId}/${photo.mediaId} downscaled to large (SEND_AS_DOCUMENT is off)`);
  }

  const basePayload = { chat_id: chatId, ...(caption ? { caption, parse_mode: 'HTML' } : {}) };

  // 1) Try primary URL
  try {
    await callTelegram(botToken, 'sendPhoto', { ...basePayload, photo: primaryUrl }, fetchImpl);
    return 'sent';
  } catch (err) {
    if (isCriticalOrStopError(err)) throw err;
  }

  // 2) Try large URL if primary was orig
  if (primaryUrl !== largeUrl) {
    try {
      await callTelegram(botToken, 'sendPhoto', { ...basePayload, photo: largeUrl }, fetchImpl);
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
      form.append('chat_id', String(chatId));
      if (caption) {
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
      }
      form.append('photo', dl.blob, `${tweet.username}_${tweet.tweetId}_${photo.mediaId}.${dl.ext}`);
      await callTelegram(botToken, 'sendPhoto', form, fetchImpl, true);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED) throw err;
      if (err?.errorCode === ErrorCodes.MEDIA_BAD_MAGIC_BYTES) throw err;
    }
  }

  // 4) sendDocument fallback for oversized original image (up to 45 MB)
  try {
    const dl = await downloadAndValidate(origUrl, 'photo', MAX_DOCUMENT_BYTES, fetchImpl);
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) {
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
    }
    form.append('document', dl.blob, `${tweet.username}_${tweet.tweetId}_${photo.mediaId}.${dl.ext}`);
    await callTelegram(botToken, 'sendDocument', form, fetchImpl, true);
    return 'sent';
  } catch (err) {
    if (isCriticalOrStopError(err)) throw err;
    if (err?.errorCode === ErrorCodes.MEDIA_EXPIRED || err?.errorCode === ErrorCodes.MEDIA_BAD_MAGIC_BYTES) {
      throw err;
    }
  }

  // 5) Final fallback: link card with original photo button
  await sendOversizedLinkCard(
    botToken,
    chatId,
    tweet,
    photo,
    origUrl,
    0,
    s.photoFailed,
    fetchImpl,
    lang,
    s.openPhoto
  );
  return 'link';
}

async function sendSingleVideoWithFallback(botToken, chatId, tweet, video, chosenUrl, playUrl, maxSeenSize, caption, fetchImpl, lang) {
  const s = getStrings(lang);
  if (chosenUrl) {
    try {
      const payload = {
        chat_id: chatId,
        video: chosenUrl,
        caption,
        parse_mode: 'HTML',
        supports_streaming: true,
      };
      if (video.width > 0) payload.width = video.width;
      if (video.height > 0) payload.height = video.height;
      if (video.duration > 0) payload.duration = Math.round(video.duration);
      if (video.thumbnailUrl) payload.thumbnail = normalizePhotoUrl(video.thumbnailUrl, 'thumb');

      await callTelegram(botToken, 'sendVideo', payload, fetchImpl);
      return 'sent';
    } catch (err) {
      if (isCriticalOrStopError(err)) throw err;
    }
  }

  await sendOversizedLinkCard(
    botToken,
    chatId,
    tweet,
    video,
    playUrl,
    maxSeenSize,
    s.videoTooBig,
    fetchImpl,
    lang
  );
  return 'link';
}

async function deliverTweetToChat(
  chatId,
  tweet,
  pendingMedia,
  botToken,
  { fetchImpl, sendAsDoc, lang, sendDelayMs = 0, lastSendRef = { at: 0 } }
) {
  const delivered = {};
  const failed = [];
  const s = getStrings(lang);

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
  const videos = pendingMedia.filter((m) => m.type === 'video');
  const gifs = pendingMedia.filter((m) => m.type === 'gif');

  // Probe videos upfront to separate URL-ready videos (eligible for mixed album) vs oversized link cards
  const readyVideos = [];
  const oversizedVideos = [];
  for (const v of videos) {
    const candidates = videoCandidates(v);
    const playUrl = candidates[0]?.url || v.url;
    let chosenUrl = null;
    let maxSeenSize = 0;
    let expired = false;

    for (const cand of candidates.slice(0, 3)) {
      const info = await probeMedia(cand.url, fetchImpl);
      if (info.expired) {
        expired = true;
        break;
      }
      if (info.contentLength > 0 && info.contentLength <= MAX_URL_VIDEO_BYTES) {
        chosenUrl = cand.url;
        break;
      }
      maxSeenSize = Math.max(maxSeenSize, info.contentLength || 0);
    }

    if (expired) {
      failed.push({ mediaId: v.mediaId, errorCode: ErrorCodes.MEDIA_EXPIRED, error: 'Video URL expired' });
    } else if (chosenUrl) {
      readyVideos.push({ media: v, chosenUrl, playUrl, maxSeenSize });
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
    const caption = buildCaption(tweet, '', new Set([item.media.type]), lang);
    try {
      await pace();
      if (item.kind === 'photo') {
        delivered[item.media.mediaId] = await sendSinglePhotoWithFallback(
          botToken,
          chatId,
          tweet,
          item.media,
          caption,
          fetchImpl,
          lang,
          { sendAsDoc }
        );
      } else {
        delivered[item.media.mediaId] = await sendSingleVideoWithFallback(
          botToken,
          chatId,
          tweet,
          item.media,
          item.chosenUrl,
          item.playUrl,
          item.maxSeenSize,
          caption,
          fetchImpl,
          lang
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
    const caption = buildCaption(tweet, '', groupTypes, lang);

    for (let i = 0; i < groupItems.length; i += 10) {
      const chunk = groupItems.slice(i, i + 10);
      const buildPayload = (forceLarge) =>
        chunk.map((item, idx) => {
          const cap = !mainCaptionSent && idx === 0 ? { caption, parse_mode: 'HTML' } : {};
          if (item.kind === 'photo') {
            const size = forceLarge || needsPhotoDownscale(item.media) ? 'large' : 'orig';
            return { type: 'photo', media: normalizePhotoUrl(item.media.url, size), ...cap };
          }
          const entry = { type: 'video', media: item.chosenUrl, supports_streaming: true, ...cap };
          if (item.media.width > 0) entry.width = item.media.width;
          if (item.media.height > 0) entry.height = item.media.height;
          if (item.media.duration > 0) entry.duration = Math.round(item.media.duration);
          return entry;
        });

      try {
        await pace();
        await callTelegram(botToken, 'sendMediaGroup', { chat_id: chatId, media: buildPayload(false) }, fetchImpl);
        markSentTime();
        for (const item of chunk) delivered[item.media.mediaId] = 'sent';
        mainCaptionSent = true;
      } catch (err) {
        if (isCriticalOrStopError(err)) throw err;
        // Retry group with large photo URLs
        let groupOk = false;
        try {
          await pace();
          await callTelegram(botToken, 'sendMediaGroup', { chat_id: chatId, media: buildPayload(true) }, fetchImpl);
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
                  chatId,
                  tweet,
                  item.media,
                  itemCaption,
                  fetchImpl,
                  lang,
                  { sendAsDoc }
                );
              } else {
                delivered[item.media.mediaId] = await sendSingleVideoWithFallback(
                  botToken,
                  chatId,
                  tweet,
                  item.media,
                  item.chosenUrl,
                  item.playUrl,
                  item.maxSeenSize,
                  itemCaption,
                  fetchImpl,
                  lang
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

  // Optional uncompressed original photo documents
  if (sendAsDoc && photos.length) {
    for (const p of photos) {
      if (!delivered[p.mediaId]) continue;
      try {
        await pace();
        await sendOrigPhotoDocument(botToken, chatId, tweet, p, fetchImpl, lang);
        markSentTime();
      } catch (err) {
        if (err?.isBudgetExceeded) throw err;
        console.warn(
          `sendDocument skipped ${tweet.tweetId}/${p.mediaId}:`,
          redactSecrets(err.message, { TELEGRAM_BOT_TOKEN: botToken })
        );
      }
    }
  }

  // 2) Oversized videos -> link card
  for (const ov of oversizedVideos) {
    try {
      await pace();
      await sendOversizedLinkCard(
        botToken,
        chatId,
        tweet,
        ov.media,
        ov.playUrl,
        ov.maxSeenSize,
        s.videoTooBig,
        fetchImpl,
        lang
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

  // 3) GIFs -> sendAnimation, fallback sendVideo / FormData, fallback link card
  for (const g of gifs) {
    const playUrl = videoCandidates(g)[0]?.url || g.url;
    const caption = mainCaptionSent
      ? `🎞️ @${escapeHtml(tweet.username)} · <a href="${escapeHtml(tweet.url)}">${s.viewShort}</a>`
      : buildCaption(tweet, '', new Set(['gif']), lang);

    try {
      await pace();
      const payload = { chat_id: chatId, animation: playUrl, caption, parse_mode: 'HTML' };
      if (g.width > 0) payload.width = g.width;
      if (g.height > 0) payload.height = g.height;
      if (g.duration > 0) payload.duration = Math.round(g.duration);
      if (g.thumbnailUrl) payload.thumbnail = normalizePhotoUrl(g.thumbnailUrl, 'thumb');

      await callTelegram(botToken, 'sendAnimation', payload, fetchImpl);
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
      form.append('chat_id', String(chatId));
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
      form.append('animation', dl.blob, `${tweet.username}_${tweet.tweetId}_${g.mediaId}.mp4`);
      await pace();
      await callTelegram(botToken, 'sendAnimation', form, fetchImpl, true);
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
      await pace();
      await sendOversizedLinkCard(
        botToken,
        chatId,
        tweet,
        g,
        playUrl,
        0,
        s.gifFailed,
        fetchImpl,
        lang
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

  return { delivered, failed };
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
    lastSendRef = { at: 0 },
  } = {}
) {
  const delivered = {};
  const failed = [];
  const deliveredByChat = {};
  const failedByChat = {};
  const disabledChats = [];
  let rateLimited = null;
  let authError = null;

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
    return { delivered, failed, deliveredByChat, failedByChat, disabledChats, rateLimited, authError };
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
      });

      // Refresh expired media URL once via single-status lookup and retry expired items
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
            });
            Object.assign(res.delivered, retryRes.delivered);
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
  }

  for (const mid of failedSet) {
    failed.push(mid);
  }
  return { delivered, failed, deliveredByChat, failedByChat, disabledChats, rateLimited, authError };
}
