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
