const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MB
const BOT_TOKEN_PATTERN = /bot\d+:[A-Za-z0-9_-]{10,}/g;
const QUERY_KEY_PATTERN = /([?&]key=)[^&\s"']+/gi;

const encoder = new TextEncoder();

export function timingSafeEqual(a, b) {
  const bytesA = encoder.encode(String(a ?? ''));
  const bytesB = encoder.encode(String(b ?? ''));
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const ba = i < bytesA.length ? bytesA[i] : 0;
    const bb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0;
}

export function isInsecureDevAllowed(env) {
  return String(env?.ALLOW_INSECURE_DEV || '').trim().toLowerCase() === 'true';
}

function bytesToHex(buffer) {
  const view = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function deriveWebhookSecret(env) {
  const explicit = String(env?.WEBHOOK_SECRET || '').trim();
  if (explicit) {
    return explicit.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 256);
  }
  const triggerKey = String(env?.TRIGGER_KEY || '').trim();
  if (!triggerKey) return '';
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`tw-to-tg-webhook:${triggerKey}`));
  return bytesToHex(digest);
}

export function extractBearerOrTriggerKey(request) {
  const direct = request.headers.get('X-Trigger-Key') || request.headers.get('x-trigger-key');
  if (direct) return direct.trim();
  const auth = request.headers.get('Authorization') || request.headers.get('authorization') || '';
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

export function authorizeHttpRequest(request, env) {
  const url = new URL(request.url);
  if (url.searchParams.has('key')) {
    return {
      ok: false,
      status: 400,
      error: 'Query parameter ?key= is disabled for security. Use X-Trigger-Key or Authorization: Bearer header.',
    };
  }

  const key = String(env?.TRIGGER_KEY || '').trim();
  if (!key) {
    if (isInsecureDevAllowed(env)) {
      return { ok: true };
    }
    return {
      ok: false,
      status: 503,
      error: 'TRIGGER_KEY is not configured',
    };
  }

  const provided = extractBearerOrTriggerKey(request);
  if (!provided || !timingSafeEqual(provided, key)) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized',
    };
  }
  return { ok: true };
}

export async function verifyTelegramWebhook(request, env) {
  const contentType = String(request.headers.get('Content-Type') || request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    return { ok: false, status: 415, error: 'Content-Type must be application/json' };
  }

  const expectedSecret = await deriveWebhookSecret(env);
  if (!expectedSecret) {
    if (!isInsecureDevAllowed(env)) {
      return { ok: false, status: 503, error: 'Webhook secret is not configured' };
    }
  } else {
    const providedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!providedSecret || !timingSafeEqual(providedSecret, expectedSecret)) {
      return { ok: false, status: 401, error: 'Unauthorized' };
    }
  }

  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (declaredLen > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }

  const rawBody = await request.text();
  if (encoder.encode(rawBody).byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return { ok: false, status: 413, error: 'Payload too large' };
  }

  let update;
  try {
    update = JSON.parse(rawBody);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON payload' };
  }

  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    return { ok: false, status: 400, error: 'Invalid Telegram update payload' };
  }

  return { ok: true, update };
}

export function redactSecrets(input, env = {}) {
  let text = String(input ?? '');
  text = text.replace(BOT_TOKEN_PATTERN, 'bot[REDACTED]');
  text = text.replace(QUERY_KEY_PATTERN, '$1[REDACTED]');

  const secrets = [env?.TELEGRAM_BOT_TOKEN, env?.TRIGGER_KEY, env?.WEBHOOK_SECRET];
  for (const s of secrets) {
    const cleaned = String(s || '').trim();
    if (cleaned.length >= 4) {
      text = text.split(cleaned).join('[REDACTED]');
    }
  }
  return text;
}

const decoder = new TextDecoder();

export function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(encoded) {
  const raw = String(encoded || '').trim();
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function extractTwimgVideoPath(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'video.twimg.com') {
    return null;
  }
  const rel = parsed.pathname.replace(/^\/+/, '') + parsed.search;
  if (!rel) return null;
  return rel;
}

export function validateAndBuildTwimgVideoUrl(encodedPath) {
  const decoded = base64UrlDecode(encodedPath);
  if (!decoded) return null;
  if (
    decoded.includes('..') ||
    decoded.includes('//') ||
    decoded.includes('\\') ||
    decoded.includes('@') ||
    /[\x00-\x1f\x7f\s]/.test(decoded)
  ) {
    return null;
  }
  const slashIdx = decoded.indexOf('/');
  const colonIdx = decoded.indexOf(':');
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    return null;
  }
  const cleanRel = decoded.replace(/^\/+/, '');
  if (!cleanRel) return null;
  let parsed;
  try {
    parsed = new URL(`https://video.twimg.com/${cleanRel}`);
  } catch {
    return null;
  }
  if (parsed.origin !== 'https://video.twimg.com') return null;
  return parsed.toString();
}

export function deriveDownloadKey(env) {
  const triggerKey = String(env?.TRIGGER_KEY || '').trim();
  if (!triggerKey) return '';
  return `tw-to-tg-dl:${triggerKey}`;
}

export async function computeDownloadSignature(secret, payload) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(String(payload)));
  return bytesToHex(sigBuf).slice(0, 32);
}

export function sanitizeDownloadFilename(raw, fallback = 'video.mp4') {
  let clean = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64);
  if (!clean) clean = fallback;
  if (!/\.mp4$/i.test(clean)) {
    clean = clean.replace(/\.+$/, '') + '.mp4';
  }
  return clean;
}

export async function signDownloadUrl({
  workerPublicUrl,
  videoUrl,
  tweetId = '',
  username = '',
  mediaId = '',
  filename = '',
  ttlDays = 7,
  env = {},
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const base = String(workerPublicUrl || '').trim().replace(/\/+$/, '');
  const secret = deriveDownloadKey(env);
  const relPath = extractTwimgVideoPath(videoUrl);
  if (!base || !secret || !relPath) return null;

  const t = String(tweetId || '').trim();
  const u = String(username || '').trim().replace(/^@+/, '');
  const m = String(mediaId || '').trim();
  const p = base64UrlEncode(relPath);
  const safeDays = Math.max(1, Math.min(30, Number(ttlDays) || 7));
  const exp = Math.floor(nowSec) + Math.floor(safeDays * 86400);
  const fn = sanitizeDownloadFilename(filename || `${u || 'x'}_${t || 'video'}.mp4`);
  const sig = await computeDownloadSignature(secret, `${t}|${u}|${m}|${p}|${fn}|${exp}`);

  const qs = new URLSearchParams({ t, u, m, p, fn, exp: String(exp), v: '2', sig });
  return `${base}/dl?${qs.toString()}`;
}

export async function verifyDownloadRequest(request, env, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const secret = deriveDownloadKey(env);
  if (!secret) {
    return { ok: false, status: 503, error: 'TRIGGER_KEY is not configured' };
  }
  const url = new URL(request.url);
  const t = url.searchParams.get('t') || '';
  const u = url.searchParams.get('u') || '';
  const m = url.searchParams.get('m') || '';
  const p = url.searchParams.get('p') || '';
  const fn = url.searchParams.get('fn') || '';
  const v = url.searchParams.get('v') || '';
  const expRaw = url.searchParams.get('exp') || '';
  const sig = url.searchParams.get('sig') || '';

  const targetUrl = validateAndBuildTwimgVideoUrl(p);
  if (!targetUrl) {
    return { ok: false, status: 400, error: 'Invalid media path' };
  }
  if (!/^\d+$/.test(expRaw)) {
    return { ok: false, status: 400, error: 'Invalid expiration' };
  }
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= nowSec) {
    return { ok: false, status: 403, error: 'Download link expired' };
  }
  // v=2 binds filename (fn) into HMAC; legacy v=1 fallback kept temporarily until v1.3.0.
  const payloadStr = v === '2' ? `${t}|${u}|${m}|${p}|${fn}|${exp}` : `${t}|${u}|${m}|${p}|${exp}`;
  if (v && v !== '1' && v !== '2') {
    return { ok: false, status: 403, error: 'Unsupported signature version' };
  }
  const expectedSig = await computeDownloadSignature(secret, payloadStr);
  if (!sig || !timingSafeEqual(sig, expectedSig)) {
    return { ok: false, status: 403, error: 'Invalid signature' };
  }

  return {
    ok: true,
    targetUrl,
    tweetId: t,
    username: u,
    mediaId: m,
    filename: sanitizeDownloadFilename(fn || `${u || 'x'}_${t || 'video'}.mp4`),
  };
}
