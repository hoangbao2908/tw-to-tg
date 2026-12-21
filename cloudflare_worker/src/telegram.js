import { normalizePhotoUrl, probeContentLength, videoCandidates } from './fx.js';

const MAX_CAPTION_LEN = 1024;
const MAX_URL_VIDEO_BYTES = 19 * 1024 * 1024; // Telegram URL-fetch limit is ~20 MB
const MAX_DOCUMENT_BYTES = 45 * 1024 * 1024;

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

const STRINGS = {
  en: {
    repostedFrom: 'reposted from',
    viewOriginal: 'View on X',
    viewShort: 'View post',
    playFullVideo: '▶️ Play full video',
    openOnX: '🔗 Open on X',
    originalDoc: '📎 Original uncompressed file',
    videoTooBig: 'Video exceeds Telegram Bot direct fetch limit. Tap below to play the original.',
    gifFailed: 'Could not send GIF directly. Tap below to view.',
  },
  vi: {
    repostedFrom: 'đăng lại từ',
    viewOriginal: 'Xem bài gốc trên X',
    viewShort: 'Xem bài gốc',
    playFullVideo: '▶️ Xem video đầy đủ',
    openOnX: '🔗 Mở trên X',
    originalDoc: '📎 File gốc không nén',
    videoTooBig: 'Video vượt giới hạn tải trực tiếp của Telegram Bot. Nhấn nút bên dưới để xem bản gốc.',
    gifFailed: 'Không gửi được GIF trực tiếp. Nhấn nút bên dưới để xem.',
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

export async function callTelegram(botToken, method, body, fetchImpl = fetch, isFormData = false) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
      body: isFormData ? body : JSON.stringify(body),
    });
    const payload = await res.json().catch(() => ({}));
    if (res.ok && payload?.ok) return payload;

    if (res.status === 429) {
      const retryAfter = Number(payload?.parameters?.retry_after || 3);
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, (retryAfter + 1) * 1000));
        continue;
      }
    }
    throw new Error(`Telegram ${method} failed (${res.status}): ${payload?.description || res.statusText}`);
  }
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
  language = 'en'
) {
  const s = getStrings(language);
  const facts = [formatSize(sizeBytes), media.duration ? `${Math.round(media.duration)}s` : ''].filter(Boolean);
  const note = `${facts.length ? `📦 ${facts.join(' · ')}\n` : ''}⚠️ ${escapeHtml(reason)}`;
  const caption = buildCaption(tweet, note, new Set([media.type]), language);
  const keyboard = [];
  if (playUrl) {
    keyboard.push([{ text: `${s.playFullVideo}${sizeBytes ? ` (${formatSize(sizeBytes)})` : ''}`, url: playUrl }]);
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
    } catch {
      // fall through to sendMessage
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

async function sendOrigPhotoDocument(botToken, chatId, tweet, media, fetchImpl, language = 'en') {
  const s = getStrings(language);
  const origUrl = normalizePhotoUrl(media.url, 'orig');
  const size = await probeContentLength(origUrl, fetchImpl);
  if (size > MAX_DOCUMENT_BYTES) return;
  const res = await fetchImpl(origUrl);
  if (!res.ok) return;
  const blob = await res.blob();
  if (blob.size > MAX_DOCUMENT_BYTES) return;

  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', `${s.originalDoc} — @${tweet.username}`);
  form.append('document', blob, `${tweet.username}_${tweet.tweetId}_${media.mediaId}.jpg`);
  await callTelegram(botToken, 'sendDocument', form, fetchImpl, true);
}

async function deliverTweetToChat(
  chatId,
  tweet,
  pendingMedia,
  botToken,
  { fetchImpl, sendAsDoc, lang }
) {
  const delivered = {};
  const failed = [];
  const s = getStrings(lang);

  const photos = pendingMedia.filter((m) => m.type === 'photo');
  const videos = pendingMedia.filter((m) => m.type === 'video');
  const gifs = pendingMedia.filter((m) => m.type === 'gif');

  let mainCaptionSent = false;

  // 1) Photos (sent via URL directly so 0 bytes enter Worker RAM)
  if (photos.length === 1) {
    const p = photos[0];
    const url = normalizePhotoUrl(p.url, needsPhotoDownscale(p) ? 'large' : 'orig');
    const caption = buildCaption(tweet, '', new Set(['photo']), lang);
    try {
      await callTelegram(
        botToken,
        'sendPhoto',
        { chat_id: chatId, photo: url, caption, parse_mode: 'HTML' },
        fetchImpl
      );
      delivered[p.mediaId] = 'sent';
      mainCaptionSent = true;
    } catch {
      try {
        await callTelegram(
          botToken,
          'sendPhoto',
          { chat_id: chatId, photo: normalizePhotoUrl(p.url, 'large'), caption, parse_mode: 'HTML' },
          fetchImpl
        );
        delivered[p.mediaId] = 'sent';
        mainCaptionSent = true;
      } catch (err) {
        console.error(`sendPhoto failed ${tweet.tweetId}/${p.mediaId}:`, err.message);
        failed.push(p.mediaId);
      }
    }
  } else if (photos.length > 1) {
    const caption = buildCaption(tweet, '', new Set(['photo']), lang);
    for (let i = 0; i < photos.length; i += 10) {
      const chunk = photos.slice(i, i + 10);
      const mediaPayload = chunk.map((p, idx) => ({
        type: 'photo',
        media: normalizePhotoUrl(p.url, needsPhotoDownscale(p) ? 'large' : 'orig'),
        ...(i === 0 && idx === 0 && !mainCaptionSent ? { caption, parse_mode: 'HTML' } : {}),
      }));
      try {
        await callTelegram(botToken, 'sendMediaGroup', { chat_id: chatId, media: mediaPayload }, fetchImpl);
        for (const p of chunk) delivered[p.mediaId] = 'sent';
        mainCaptionSent = true;
      } catch {
        // Fallback to large URLs
        const fallbackPayload = chunk.map((p, idx) => ({
          type: 'photo',
          media: normalizePhotoUrl(p.url, 'large'),
          ...(i === 0 && idx === 0 && !mainCaptionSent ? { caption, parse_mode: 'HTML' } : {}),
        }));
        try {
          await callTelegram(
            botToken,
            'sendMediaGroup',
            { chat_id: chatId, media: fallbackPayload },
            fetchImpl
          );
          for (const p of chunk) delivered[p.mediaId] = 'sent';
          mainCaptionSent = true;
        } catch (err) {
          console.error(`sendMediaGroup failed ${tweet.tweetId}:`, err.message);
          for (const p of chunk) failed.push(p.mediaId);
        }
      }
    }
  }

  // Optional uncompressed original photos
  if (sendAsDoc && photos.length) {
    for (const p of photos) {
      if (!delivered[p.mediaId]) continue;
      try {
        await sendOrigPhotoDocument(botToken, chatId, tweet, p, fetchImpl, lang);
      } catch (err) {
        console.warn(`sendDocument skipped ${tweet.tweetId}/${p.mediaId}:`, err.message);
      }
    }
  }

  // 2) Videos (URL if <= 19 MB, otherwise poster + inline Play button)
  for (const v of videos) {
    const candidates = videoCandidates(v);
    const playUrl = candidates[0]?.url || v.url;
    let chosenUrl = null;
    let maxSeenSize = 0;

    for (const cand of candidates.slice(0, 3)) {
      const size = await probeContentLength(cand.url, fetchImpl);
      if (size > 0 && size <= MAX_URL_VIDEO_BYTES) {
        chosenUrl = cand.url;
        break;
      }
      maxSeenSize = Math.max(maxSeenSize, size);
    }

    const caption = mainCaptionSent
      ? `🎬 @${escapeHtml(tweet.username)} · <a href="${escapeHtml(tweet.url)}">${s.viewShort}</a>`
      : buildCaption(tweet, '', new Set(['video']), lang);

    if (chosenUrl) {
      try {
        await callTelegram(
          botToken,
          'sendVideo',
          {
            chat_id: chatId,
            video: chosenUrl,
            caption,
            parse_mode: 'HTML',
            supports_streaming: true,
          },
          fetchImpl
        );
        delivered[v.mediaId] = 'sent';
        mainCaptionSent = true;
        continue;
      } catch {
        // Fall through to link card
      }
    }

    try {
      await sendOversizedLinkCard(
        botToken,
        chatId,
        tweet,
        v,
        playUrl,
        maxSeenSize,
        s.videoTooBig,
        fetchImpl,
        lang
      );
      delivered[v.mediaId] = 'link';
      mainCaptionSent = true;
    } catch (err) {
      console.error(`Video card failed ${tweet.tweetId}/${v.mediaId}:`, err.message);
      failed.push(v.mediaId);
    }
  }

  // 3) GIFs
  for (const g of gifs) {
    const playUrl = videoCandidates(g)[0]?.url || g.url;
    const caption = mainCaptionSent
      ? `🎞️ @${escapeHtml(tweet.username)} · <a href="${escapeHtml(tweet.url)}">${s.viewShort}</a>`
      : buildCaption(tweet, '', new Set(['gif']), lang);
    try {
      await callTelegram(
        botToken,
        'sendAnimation',
        { chat_id: chatId, animation: playUrl, caption, parse_mode: 'HTML' },
        fetchImpl
      );
      delivered[g.mediaId] = 'sent';
      mainCaptionSent = true;
    } catch {
      try {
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
        delivered[g.mediaId] = 'link';
        mainCaptionSent = true;
      } catch (err) {
        console.error(`GIF failed ${tweet.tweetId}/${g.mediaId}:`, err.message);
        failed.push(g.mediaId);
      }
    }
  }

  return { delivered, failed };
}

export async function deliverTweet(
  tweet,
  pendingMedia,
  env,
  {
    dryRun = false,
    fetchImpl = fetch,
    sendAsDocument = undefined,
    language = undefined,
    recipients = undefined,
  } = {}
) {
  const delivered = {};
  const failed = [];
  if (!pendingMedia.length) return { delivered, failed };

  if (dryRun) {
    for (const m of pendingMedia) delivered[m.mediaId] = 'sent';
    return { delivered, failed };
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

  const targetChats =
    Array.isArray(recipients) && recipients.length
      ? recipients
      : [String(env.TELEGRAM_CHAT_ID || '').trim()].filter(Boolean);

  if (!targetChats.length) {
    for (const m of pendingMedia) failed.push(m.mediaId);
    return { delivered, failed };
  }

  const failedSet = new Set();
  for (const chatId of targetChats) {
    const res = await deliverTweetToChat(chatId, tweet, pendingMedia, botToken, {
      fetchImpl,
      sendAsDoc,
      lang,
    });
    for (const [mid, st] of Object.entries(res.delivered)) {
      if (!delivered[mid]) delivered[mid] = st;
    }
    for (const mid of res.failed) {
      failedSet.add(mid);
    }
  }

  for (const mid of failedSet) {
    if (!delivered[mid]) failed.push(mid);
  }
  return { delivered, failed };
}
