import { ErrorCodes, fetchWithTimeout } from '../retry.js';
import { normalizeAllowedBaseUrl } from '../utils/url.js';
import { isNewerId, tweetIdBigInt } from './contract.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const STATUS_URL_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:twitter\.com|x\.com|nitter\.[^/"'<\s]+)\/[^/"'<\s]+\/status\/(\d{1,25})/gi;
const RSS_ROOT_REGEX = /<(?:rss|feed)\b/i;

export function getRssTemplates(env) {
  return String(env?.RSS_FALLBACK_URL_TEMPLATES || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.includes('{username}'))
    .map((s) => normalizeAllowedBaseUrl(s, { allowLocalHttp: true, keepPlaceholder: true }))
    .filter(Boolean);
}

export function isValidRssXml(xmlText) {
  return RSS_ROOT_REGEX.test(String(xmlText || ''));
}

export function parseRssTweetIds(xmlText) {
  const seen = new Set();
  const ids = [];
  const text = String(xmlText || '');
  let match;
  STATUS_URL_REGEX.lastIndex = 0;
  while ((match = STATUS_URL_REGEX.exec(text)) !== null) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  ids.sort((a, b) => (tweetIdBigInt(b) > tweetIdBigInt(a) ? 1 : -1));
  return ids;
}

export async function fetchRssTimeline(
  username,
  templates = [],
  {
    fetchImpl = fetch,
    timeoutMs = 10000,
    maxHydrate = 5,
    stopBeforeId = null,
    seenCheckFn = null,
    hydrateFn = null,
  } = {}
) {
  if (!templates.length) {
    return { tweets: [], pendingIds: [], nextCursor: null, pagesFetched: 0, provider: 'rss', isEmpty200: true };
  }
  let lastErr = null;
  for (const tpl of templates) {
    const url = tpl.replace(/\{username\}/g, encodeURIComponent(username));
    try {
      const res = await fetchWithTimeout(
        url,
        { headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' } },
        { timeoutMs, fetchImpl }
      );
      if (!res.ok) {
        const err = new Error(`RSS HTTP ${res.status} on ${url}`);
        err.status = res.status;
        err.errorCode = ErrorCodes.RSS_PARSE_ERROR;
        lastErr = err;
        continue;
      }
      const xml = await res.text();
      if (!isValidRssXml(xml)) {
        const err = new Error(`Invalid RSS/Atom XML payload from ${url}`);
        err.status = 200;
        err.errorCode = ErrorCodes.RSS_BAD_XML;
        lastErr = err;
        continue;
      }
      const allIds = parseRssTweetIds(xml);
      const unseenAll = [];
      for (const id of allIds) {
        if (stopBeforeId && !isNewerId(id, stopBeforeId)) continue;
        if (seenCheckFn && (await seenCheckFn(id))) continue;
        unseenAll.push(id);
      }

      const limit = Math.max(0, Number(maxHydrate) || 0);
      const toHydrate = unseenAll.slice(0, limit);
      const overflowIds = unseenAll.slice(limit);
      const pendingIds = [];
      const tweets = [];

      if (hydrateFn) {
        for (let i = 0; i < toHydrate.length; i++) {
          const id = toHydrate[i];
          try {
            const hydrated = await hydrateFn(username, id);
            if (!hydrated) continue;
            if (typeof hydrated === 'object' && 'status' in hydrated) {
              if (hydrated.status === 'ok' && hydrated.tweet) {
                tweets.push(hydrated.tweet);
              } else if (hydrated.status === 'transient_error') {
                pendingIds.push({
                  tweetId: id,
                  errorCode: hydrated.errorCode || ErrorCodes.PROVIDER_ALL_FAILED,
                  error: hydrated.error || 'Hydration failed',
                });
              }
              // 'no_media' and 'not_found' are intentionally ignored (not queued)
            } else {
              tweets.push(hydrated);
            }
          } catch (err) {
            if (err?.isBudgetExceeded) {
              for (let j = i; j < toHydrate.length; j++) {
                pendingIds.push({
                  tweetId: toHydrate[j],
                  errorCode: ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED,
                  error: 'Deferred due to subrequest budget',
                });
              }
              break;
            }
            pendingIds.push({
              tweetId: id,
              errorCode: err?.errorCode || ErrorCodes.PROVIDER_ALL_FAILED,
              error: err?.message || 'Hydration error',
            });
          }
        }
        for (const id of overflowIds) {
          pendingIds.push({ tweetId: id, errorCode: null, error: 'Deferred (exceeded maxHydrate)' });
        }
      } else {
        for (const id of unseenAll) {
          pendingIds.push({ tweetId: id, errorCode: null, error: 'Pending hydration' });
        }
      }

      return {
        tweets,
        pendingIds,
        nextCursor: null,
        pagesFetched: 1,
        baseUrl: url,
        provider: 'rss',
        discoveredIds: allIds.length,
        isEmpty200: allIds.length === 0,
      };
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error(`RSS fallback failed for @${username}`);
}
