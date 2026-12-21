import { deriveWebhookSecret, handleTelegramUpdate, setupTelegramWebhook } from './bot.js';
import { fetchUserMedia, isNewerId, tweetIdBigInt } from './fx.js';
import {
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  getLastTweetId,
  hasAccount,
  isMediaDelivered,
  isMediaSeen,
  loadState,
  markBaseline,
  markMedia,
  saveState,
  updateAccount,
} from './storage.js';
import { deliverTweet } from './telegram.js';

function parseMediaTypes(raw) {
  const valid = new Set(['photo', 'video', 'gif']);
  const chosen = new Set(
    String(raw || 'photo,video,gif')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => valid.has(s))
  );
  return chosen.size ? chosen : valid;
}

function newerId(a, b) {
  if (!a) return b;
  if (!b) return a;
  return isNewerId(a, b) ? a : b;
}

export async function pollAccount(username, state, env, { dryRun = false, backfill = 0, fetchImpl = fetch } = {}) {
  const allowedTypes = parseMediaTypes(env.MEDIA_TYPES);
  const includeReposts = String(env.INCLUDE_REPOSTS || 'false').toLowerCase() === 'true';
  const sendAsDocument = getEffectiveSendAsDocument(state, env);
  const language = getEffectiveLanguage(state, env);
  const recipients = getEffectiveRecipients(state, env);
  const maxPages = Math.max(1, Number(env.MAX_PAGES_PER_POLL) || 1);
  const maxTweets = Math.max(1, Number(env.MAX_TWEETS_PER_RUN) || 5);
  const baseUrl = String(env.FXTWITTER_BASE_URL || 'https://api.fxtwitter.com').replace(/\/+$/, '');

  const isNew = !hasAccount(state, username);
  const lastId = getLastTweetId(state, username);

  const tweets = await fetchUserMedia(username, {
    baseUrl,
    includeReposts,
    maxPages: backfill > 0 ? Math.max(maxPages, 2) : maxPages,
    stopBeforeId: backfill > 0 || isNew ? null : lastId,
    allowedTypes,
    fetchImpl,
  });

  if (!tweets.length) {
    if (!dryRun && !isNew) updateAccount(state, username, { lastError: null });
    return { username, fetched: 0, deliveredTweets: 0, baseline: false };
  }

  const nonReposts = tweets.filter((t) => !t.isRepost);
  const newestNonRepost = nonReposts.length ? nonReposts[0].tweetId : null;
  const baselineBookmark = newestNonRepost || tweets[0].tweetId;

  if (isNew && backfill === 0) {
    const mediaKeys = tweets.flatMap((t) => t.media.map((m) => [t.tweetId, m.mediaId]));
    if (!dryRun) markBaseline(state, username, baselineBookmark, mediaKeys);
    return { username, fetched: tweets.length, deliveredTweets: 0, baseline: true };
  }

  if (backfill > 0) {
    if (isNew && !dryRun) {
      updateAccount(state, username, { lastTweetId: baselineBookmark, lastError: null });
    }
    const picked = [];
    for (const t of tweets) {
      const pending = t.media.filter((m) => !isMediaDelivered(state, t.tweetId, m.mediaId));
      if (pending.length) picked.push([t, pending]);
      if (picked.length >= backfill) break;
    }
    picked.reverse();
    let deliveredTweets = 0;
    for (const [tweet, pending] of picked) {
      const res = await deliverTweet(tweet, pending, env, { dryRun, fetchImpl, sendAsDocument, language, recipients });
      if (Object.keys(res.delivered).length) {
        deliveredTweets++;
        if (!dryRun) {
          for (const [mid, st] of Object.entries(res.delivered)) {
            markMedia(state, username, tweet.tweetId, mid, st);
          }
          updateAccount(state, username, { incrementSent: Object.keys(res.delivered).length });
        }
      }
    }
    return { username, fetched: tweets.length, deliveredTweets, baseline: false };
  }

  const candidates = [];
  for (const t of tweets) {
    const unseen = t.media.filter((m) => !isMediaSeen(state, t.tweetId, m.mediaId));
    if (!unseen.length) continue;
    if (t.isRepost || isNewerId(t.tweetId, lastId)) {
      candidates.push([t, unseen]);
    }
  }
  candidates.sort((a, b) => (tweetIdBigInt(a[0].tweetId) > tweetIdBigInt(b[0].tweetId) ? 1 : -1));

  let highestCompleted = lastId;
  let blockedOrDeferred = false;
  let deliveredTweets = 0;

  for (let i = 0; i < candidates.length; i++) {
    if (i >= maxTweets) {
      blockedOrDeferred = true;
      break;
    }
    const [tweet, pending] = candidates[i];
    const res = await deliverTweet(tweet, pending, env, { dryRun, fetchImpl, sendAsDocument, language, recipients });
    const deliveredEntries = Object.entries(res.delivered);
    if (deliveredEntries.length) {
      deliveredTweets++;
      if (!dryRun) {
        for (const [mid, st] of deliveredEntries) {
          markMedia(state, username, tweet.tweetId, mid, st);
        }
        updateAccount(state, username, { incrementSent: deliveredEntries.length });
      }
    }
    if (res.failed.length) {
      blockedOrDeferred = true;
      break;
    }
    if (!tweet.isRepost) {
      highestCompleted = newerId(highestCompleted, tweet.tweetId);
    }
  }

  const nextBookmark = blockedOrDeferred ? highestCompleted : newerId(highestCompleted, newestNonRepost);
  if (!dryRun) {
    updateAccount(state, username, {
      lastTweetId: nextBookmark,
      lastError: blockedOrDeferred ? 'Deferred or partial failure' : null,
    });
  }

  return { username, fetched: tweets.length, deliveredTweets, baseline: false, deferred: blockedOrDeferred };
}

export async function runPoll(env, { dryRun = false, backfill = 0, fetchImpl = fetch } = {}) {
  if (!dryRun && (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID)) {
    throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');
  }

  const state = await loadState(env.STATE_KV);
  const accounts = getEffectiveAccounts(state, env);
  if (!accounts.length) {
    return [];
  }

  const results = [];
  for (const username of accounts) {
    try {
      const r = await pollAccount(username, state, env, { dryRun, backfill, fetchImpl });
      results.push(r);
    } catch (err) {
      console.error(`@${username} poll error:`, err.message);
      if (!dryRun) {
        updateAccount(state, username, { lastError: String(err.message || err).slice(0, 300) });
      }
      results.push({ username, error: err.message });
    }
  }

  if (!dryRun) {
    await saveState(env.STATE_KV, state);
  }
  return results;
}

function authorized(request, env) {
  const key = String(env.TRIGGER_KEY || '').trim();
  if (!key) return true;
  const url = new URL(request.url);
  const provided = request.headers.get('x-trigger-key') || url.searchParams.get('key') || '';
  return provided === key;
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runPoll(env).then((results) => {
        console.log('Cron poll completed:', JSON.stringify(results));
      })
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true });
    }

    if (url.pathname === '/webhook' && request.method === 'POST') {
      const expectedSecret = deriveWebhookSecret(env);
      if (expectedSecret) {
        const providedSecret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
        if (providedSecret !== expectedSecret) {
          return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
        }
      }
      try {
        const update = await request.json();
        await handleTelegramUpdate(update, env, {
          ctx,
          runPollFn: runPoll,
          pollAccountFn: pollAccount,
        });
      } catch (err) {
        console.error('Webhook handling error:', err.message);
      }
      // Always return 200 so Telegram does not repeatedly retry a failing update.
      return Response.json({ ok: true });
    }

    if (!authorized(request, env)) {
      return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }

    if (url.pathname === '/setup-webhook') {
      try {
        const info = await setupTelegramWebhook(request, env);
        return Response.json({ ok: true, ...info });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    if (url.pathname === '/status') {
      const state = await loadState(env.STATE_KV);
      return Response.json({
        ok: true,
        targetAccounts: getEffectiveAccounts(state, env),
        recipientChats: getEffectiveRecipients(state, env),
        sendAsDocument: getEffectiveSendAsDocument(state, env),
        language: getEffectiveLanguage(state, env),
        accounts: state.accounts,
        trackedMediaCount: Object.keys(state.sentMedia).length,
      });
    }

    if (url.pathname === '/run') {
      const backfill = Math.max(0, Number(url.searchParams.get('backfill') || 0));
      const dryRun = url.searchParams.get('dry_run') === '1';
      const results = await runPoll(env, { dryRun, backfill });
      return Response.json({ ok: true, results });
    }

    return Response.json({
      ok: true,
      endpoints: [
        '/health',
        '/status',
        '/run?backfill=0&dry_run=0',
        '/setup-webhook',
        '/webhook (POST)',
      ],
    });
  },
};
