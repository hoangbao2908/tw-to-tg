export const ErrorCodes = Object.freeze({
  // FxTwitter / X upstream
  FX_404_TRANSIENT: 'FX_404_TRANSIENT',
  FX_404_NOT_FOUND: 'FX_404_NOT_FOUND',
  FX_403_PROTECTED: 'FX_403_PROTECTED',
  FX_403_SUSPENDED: 'FX_403_SUSPENDED',
  FX_403_TRANSIENT: 'FX_403_TRANSIENT',
  FX_429_RATE_LIMIT: 'FX_429_RATE_LIMIT',
  FX_5XX: 'FX_5XX',
  FX_TIMEOUT: 'FX_TIMEOUT',
  FX_BAD_JSON: 'FX_BAD_JSON',
  FX_BAD_SCHEMA: 'FX_BAD_SCHEMA',
  FX_NETWORK: 'FX_NETWORK',

  // Telegram Bot API
  TG_429: 'TG_429',
  TG_403_BLOCKED: 'TG_403_BLOCKED',
  TG_404_CHAT_NOT_FOUND: 'TG_404_CHAT_NOT_FOUND',
  TG_401_UNAUTHORIZED: 'TG_401_UNAUTHORIZED',
  TG_400_BAD_MEDIA: 'TG_400_BAD_MEDIA',
  TG_400_BAD_REQUEST: 'TG_400_BAD_REQUEST',
  TG_5XX: 'TG_5XX',
  TG_TIMEOUT: 'TG_TIMEOUT',
  TG_NETWORK: 'TG_NETWORK',

  // Media validation
  MEDIA_EXPIRED: 'MEDIA_EXPIRED',
  MEDIA_INVALID_TYPE: 'MEDIA_INVALID_TYPE',
  MEDIA_BAD_MAGIC_BYTES: 'MEDIA_BAD_MAGIC_BYTES',
  MEDIA_TOO_LARGE: 'MEDIA_TOO_LARGE',

  // Runtime / Storage
  DB_WRITE_FAIL: 'DB_WRITE_FAIL',
  SUBREQUEST_BUDGET_EXCEEDED: 'SUBREQUEST_BUDGET_EXCEEDED',
  LOCK_BUSY: 'LOCK_BUSY',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  DLQ_MOVED: 'DLQ_MOVED',

  // Multi-provider fallbacks
  PROVIDER_ALL_FAILED: 'PROVIDER_ALL_FAILED',
  UPSTREAM_404_ENDPOINT: 'UPSTREAM_404_ENDPOINT',
  VX_5XX: 'VX_5XX',
  VX_BAD_JSON: 'VX_BAD_JSON',
  SYND_429: 'SYND_429',
  SYND_403: 'SYND_403',
  SYND_EMPTY_TIMELINE: 'SYND_EMPTY_TIMELINE',
  SYND_BOT_WALL: 'SYND_BOT_WALL',
  SYND_BAD_JSON: 'SYND_BAD_JSON',
  RSS_PARSE_ERROR: 'RSS_PARSE_ERROR',
  RSS_BAD_XML: 'RSS_BAD_XML',
});

export function computeBackoffMs(
  attempt,
  { baseDelayMs = 400, maxDelayMs = 8000, randomFn = Math.random } = {}
) {
  if (baseDelayMs <= 0) return 0;
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const jitter = 0.5 + randomFn() * 0.5;
  return Math.round(exp * jitter);
}

export function parseRetryAfterSeconds(headerValue) {
  if (headerValue === null || headerValue === undefined) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const val = Number(raw);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return null;
}

export function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SubrequestBudget {
  constructor(maxSubrequests = 40) {
    this.max = Math.max(1, Number(maxSubrequests) || 40);
    this.used = 0;
  }

  remaining() {
    return Math.max(0, this.max - this.used);
  }

  canSpend(count = 1) {
    return this.used + Math.max(0, count) <= this.max;
  }

  consume(count = 1) {
    const n = Math.max(0, count);
    if (this.used + n > this.max) {
      const err = new Error(`Subrequest budget exceeded (${this.used + n}/${this.max})`);
      err.errorCode = ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED;
      err.noRetry = true;
      err.isBudgetExceeded = true;
      throw err;
    }
    this.used += n;
  }

  wrapFetch(fetchImpl = fetch) {
    return async (url, init) => {
      this.consume(1);
      return fetchImpl(url, init);
    };
  }
}

export async function fetchWithTimeout(
  url,
  init = {},
  { timeoutMs = 15000, fetchImpl = fetch } = {}
) {
  const opts = { ...init };
  if (timeoutMs > 0 && !opts.signal && typeof AbortSignal?.timeout === 'function') {
    opts.signal = AbortSignal.timeout(timeoutMs);
  }
  try {
    return await fetchImpl(url, opts);
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      err.isTimeout = true;
    }
    throw err;
  }
}
