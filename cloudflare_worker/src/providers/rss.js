import { ErrorCodes, fetchWithTimeout } from '../retry.js';
import { tweetIdBigInt } from './contract.js';

const USER_AGENT = 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)';
const STATUS_URL_REGEX = /(?:https?:\/\/)?(?:www\.)?(?:twitter\.com|x\.com|nitter\.[^/"'<\s]+)\/[^/"'<\s]+\/status\/(\d{1,25})/gi;

export function getRssTemplates(env) {
  return String(env?.RSS_FALLBACK_URL_TEMPLATES || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.includes('{username}'));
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
    seenCheckFn = null,
    hydrateFn = null,
  } = {}
) {
  if (!templates.length) {
    return { tweets: [], nextCursor: null, pagesFetched: 0, provider: 'rss' };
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
      const allIds = parseRssTweetIds(xml);
      const unseenIds = [];
      for (const id of allIds) {
        if (seenCheckFn && (await seenCheckFn(id))) continue;
        unseenIds.push(id);
        if (unseenIds.length >= maxHydrate) break;
      }
      const tweets = [];
      if (hydrateFn) {
        for (const id of unseenIds) {
          const tweet = await hydrateFn(username, id);
          if (tweet) tweets.push(tweet);
        }
      }
      return { tweets, nextCursor: null, pagesFetched: 1, baseUrl: url, provider: 'rss', discoveredIds: allIds.length };
    } catch (err) {
      if (err?.isBudgetExceeded) throw err;
      lastErr = err;
    }
  }
  throw lastErr || new Error(`RSS fallback failed for @${username}`);
}
