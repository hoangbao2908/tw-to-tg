import { handleTelegramUpdate, setupTelegramWebhook } from './bot.js';
import {
  fetchSingleStatus,
  fetchUserMediaWithCursor,
  getFxBaseUrls,
  isNewerId,
  tweetIdBigInt,
} from './fx.js';
import { createLogger, sendAdminAlert } from './logger.js';
import { ErrorCodes, SubrequestBudget } from './retry.js';
import { authorizeHttpRequest, redactSecrets, verifyTelegramWebhook } from './security.js';
import {
  acquirePollLock,
  createOrUpdateBackfillJob,
  deleteRetryItem,
  disableRecipientChat,
  exportBackup,
  getActiveBackfillJobs,
  getCircuitState,
  getDeadLetterCount,
  getDueRetryItems,
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  getLastTweetId,
  getPendingMediaByChat,
  getPollableAccounts,
  getRecipientsForAccount,
  getRetryQueueCount,
  getTrackedMediaCount,
  hasAccount,
  initStorage,
  listAccountsMap,
  listRecipientChats,
  markBaseline,
  markMedia,
  normUser,
  pruneSentMedia,
  queryLogs,
  recordAccountFailure,
  recordAccountSuccess,
  recordCircuitFailure,
  recordCircuitSuccess,
  recordPollRun,
  releasePollLock,
  restoreBackup,
  upsertRetryItem,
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

function makeRunId(source = 'cron') {
  return `${source}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function handleDeliveryOutcome(
  db,
  env,
  username,
  tweet,
  res,
  { dryRun, logger, fetchImpl, fromRetryQueue = false }
) {
  let deliveredMediaCount = 0;

  if (!dryRun) {
    for (const [chatId, mediaMap] of Object.entries(res.deliveredByChat || {})) {
      for (const [mid, st] of Object.entries(mediaMap)) {
        await markMedia(db, username, tweet.tweetId, mid, st, chatId);
        deliveredMediaCount++;
      }
    }

    for (const dc of res.disabledChats || []) {
      await disableRecipientChat(db, dc.chatId);
      if (logger) {
        await logger.recordError({
          component: 'telegram',
          accountKey: username,
          tweetId: tweet.tweetId,
          chatId: dc.chatId,
          errorCode: dc.errorCode,
          reason: `Chat auto-disabled: ${dc.error}`,
        });
      }
    }

    if (res.authError) {
      if (logger) {
        await logger.recordError({
          component: 'telegram',
          accountKey: username,
          tweetId: tweet.tweetId,
          errorCode: ErrorCodes.TG_401_UNAUTHORIZED,
          reason: res.authError.message,
        });
      }
      await sendAdminAlert(db, env, {
        alertKey: 'critical:TG_401_UNAUTHORIZED',
        title: 'Telegram Bot Token Unauthorized (401)',
        detail: res.authError.message,
        fetchImpl,
      });
    }
  }

  let movedToDlq = false;
  if (res.failed.length && !dryRun) {
    const firstChatErr = Object.values(res.failedByChat || {}).flat()[0] || {};
    const errorCode = res.rateLimited ? ErrorCodes.TG_429 : firstChatErr.errorCode || ErrorCodes.TG_400_BAD_MEDIA;
    const errorMsg = firstChatErr.error || 'Delivery failure';
    const retryRes = await upsertRetryItem(db, {
      tweetId: tweet.tweetId,
      accountKey: username,
      payload: tweet,
      errorCode,
      error: errorMsg,
      maxRetries: Math.max(1, Number(env?.MAX_TWEET_RETRIES) || 5),
      retryAfterSeconds: res.rateLimited?.retryAfter || null,
    });
    movedToDlq = retryRes.movedToDlq;
    if (logger) {
      await logger.recordError({
        component: 'telegram',
        accountKey: username,
        tweetId: tweet.tweetId,
        errorCode: movedToDlq ? ErrorCodes.DLQ_MOVED : errorCode,
        reason: movedToDlq
          ? `Moved to DLQ after ${retryRes.retryCount} attempts: ${errorMsg}`
          : `Queued retry #${retryRes.retryCount}: ${errorMsg}`,
      });
    }
    if (movedToDlq) {
      await sendAdminAlert(db, env, {
        alertKey: `dlq:${tweet.tweetId}`,
        title: `Tweet moved to DLQ (@${username})`,
        detail: `Tweet ${tweet.tweetId} failed ${retryRes.retryCount} times.\nLast error: ${errorCode} — ${errorMsg}\nUse /retry ${tweet.tweetId} after fixing.`,
        fetchImpl,
      });
    }
  } else if (fromRetryQueue && !res.failed.length && !dryRun) {
    await deleteRetryItem(db, tweet.tweetId);
  }

  return { deliveredMediaCount, movedToDlq };
}

export async function processRetryQueue(
  db,
  env,
  { fetchImpl = fetch, budget = null, logger = null, sendDelayMs = undefined, lastSendRef = { at: 0 } } = {}
) {
  const due = await getDueRetryItems(db, 5);
  if (!due.length) return { processed: 0, succeeded: 0, failed: 0, rateLimited: false, authError: false };

  const sendAsDocument = await getEffectiveSendAsDocument(db, env);
  const language = await getEffectiveLanguage(db, env);
  const allowedTypes = parseMediaTypes(env.MEDIA_TYPES);
  const baseUrls = getFxBaseUrls(env);
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let rateLimited = false;
  let authError = false;

  for (const item of due) {
    if (budget && !budget.canSpend(2)) break;
    const tweet = item.payload;
    if (!tweet?.tweetId || !Array.isArray(tweet.media)) {
      await deleteRetryItem(db, item.tweetId);
      continue;
    }

    const recipients = await getRecipientsForAccount(db, env, item.accountKey || tweet.username);
    const pendingByChat = await getPendingMediaByChat(db, tweet, recipients, { mode: 'backfill' });
    if (!Object.keys(pendingByChat).length) {
      await deleteRetryItem(db, item.tweetId);
      continue;
    }

    processed++;
    try {
      const res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun: false,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sendDelayMs,
        lastSendRef,
        refreshTweetFn: () =>
          fetchSingleStatus(tweet.username || item.accountKey, tweet.tweetId, {
            baseUrls,
            allowedTypes,
            fetchImpl: wrappedFetch,
          }),
      });
      await handleDeliveryOutcome(db, env, tweet.username || item.accountKey, tweet, res, {
        dryRun: false,
        logger,
        fetchImpl,
        fromRetryQueue: true,
      });

      if (res.authError) {
        authError = true;
        break;
      }
      if (res.failed.length) {
        failed++;
      } else {
        succeeded++;
      }
      if (res.rateLimited) {
        rateLimited = true;
        break;
      }
    } catch (err) {
      if (err?.isBudgetExceeded) break;
      failed++;
      await upsertRetryItem(db, {
        tweetId: item.tweetId,
        accountKey: item.accountKey,
        payload: tweet,
        errorCode: err?.errorCode || 'RETRY_ERROR',
        error: redactSecrets(err.message, env),
        maxRetries: Math.max(1, Number(env?.MAX_TWEET_RETRIES) || 5),
      });
    }
  }

  return { processed, succeeded, failed, rateLimited, authError };
}

export async function processBackfillJob(
  job,
  db,
  env,
  {
    fetchImpl = fetch,
    budget = null,
    logger = null,
    sendDelayMs = undefined,
    dryRun = false,
    maxPerBatch = 5,
    includeBaseline = true,
    lastSendRef = { at: 0 },
  } = {}
) {
  const allowedTypes = parseMediaTypes(env.MEDIA_TYPES);
  const includeReposts = String(env.INCLUDE_REPOSTS || 'false').toLowerCase() === 'true';
  const sendAsDocument = await getEffectiveSendAsDocument(db, env);
  const language = await getEffectiveLanguage(db, env);
  const recipients = await getRecipientsForAccount(db, env, job.account_key || job.username);
  const baseUrls = getFxBaseUrls(env);
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  const username = job.username;
  const requested = Math.max(1, Number(job.requested_count ?? job.requestedCount) || 2);
  let deliveredCount = Math.max(0, Number(job.delivered_count ?? job.deliveredCount) || 0);
  let cursor = job.cursor || null;
  const remaining = Math.max(0, requested - deliveredCount);
  const batchLimit = Math.min(remaining, Math.max(1, maxPerBatch));

  if (!recipients.length) {
    if (!dryRun) {
      await createOrUpdateBackfillJob(db, {
        jobId: job.job_id || job.jobId,
        username,
        requestedCount: requested,
        deliveredCount,
        cursor,
        status: 'paused',
        lastError: 'No active recipient chats subscribed to this account',
        createdAt: job.created_at || job.createdAt,
      });
    }
    return {
      username,
      fetched: 0,
      deliveredTweets: 0,
      deliveredCount,
      requestedCount: requested,
      remaining,
      status: 'paused',
      noRecipients: true,
      hasMore: false,
    };
  }

  if (batchLimit === 0) {
    if (!dryRun) {
      await createOrUpdateBackfillJob(db, {
        jobId: job.job_id || job.jobId,
        username,
        requestedCount: requested,
        deliveredCount,
        cursor,
        status: 'done',
      });
    }
    return { username, deliveredTweets: 0, fetched: 0, status: 'done', remaining: 0 };
  }

  const pageRes = await fetchUserMediaWithCursor(username, {
    baseUrls,
    includeReposts,
    maxPages: 1,
    startCursor: cursor,
    allowedTypes,
    fetchImpl: wrappedFetch,
  });

  const picked = [];
  for (const t of pageRes.tweets) {
    const pendingByChat = await getPendingMediaByChat(db, t, recipients, {
      mode: 'backfill',
      includeBaseline,
    });
    if (Object.keys(pendingByChat).length) {
      picked.push([t, pendingByChat]);
    }
    if (picked.length >= batchLimit) break;
  }

  let deliveredTweets = 0;
  let stoppedEarly = false;
  let lastError = null;

  for (const [tweet, pendingByChat] of picked) {
    if (budget && !budget.canSpend(2)) {
      stoppedEarly = true;
      break;
    }
    const res = await deliverTweet(tweet, pendingByChat, env, {
      dryRun,
      fetchImpl: wrappedFetch,
      sendAsDocument,
      language,
      sendDelayMs,
      lastSendRef,
      refreshTweetFn: () =>
        fetchSingleStatus(username, tweet.tweetId, {
          baseUrls,
          allowedTypes,
          fetchImpl: wrappedFetch,
        }),
    });
    const outcome = await handleDeliveryOutcome(db, env, username, tweet, res, {
      dryRun,
      logger,
      fetchImpl,
    });
    if (Object.keys(res.delivered).length) {
      deliveredTweets++;
      deliveredCount++;
      if (!dryRun && outcome.deliveredMediaCount > 0) {
        await recordAccountSuccess(db, username, { incrementSent: outcome.deliveredMediaCount });
      }
    }
    if (res.authError) {
      stoppedEarly = true;
      lastError = res.authError.message;
      break;
    }
    if (res.rateLimited) {
      stoppedEarly = true;
      lastError = `Rate limited (${res.rateLimited.retryAfter}s)`;
      break;
    }
  }

  const nextCursor = stoppedEarly ? cursor : pageRes.nextCursor;
  const done = deliveredCount >= requested || (!stoppedEarly && !pageRes.nextCursor);
  const nextStatus = done ? 'done' : 'running';

  if (!dryRun) {
    await createOrUpdateBackfillJob(db, {
      jobId: job.job_id || job.jobId,
      username,
      requestedCount: requested,
      deliveredCount,
      cursor: nextCursor,
      status: nextStatus,
      lastError,
      createdAt: job.created_at || job.createdAt,
    });
  }

  return {
    username,
    fetched: pageRes.tweets.length,
    deliveredTweets,
    deliveredCount,
    requestedCount: requested,
    remaining: Math.max(0, requested - deliveredCount),
    status: nextStatus,
    hasMore: Boolean(nextCursor) && !done,
  };
}

export async function pollAccount(
  username,
  db,
  env,
  {
    dryRun = false,
    backfill = 0,
    fetchImpl = fetch,
    budget = null,
    logger = null,
    sendDelayMs = undefined,
    lastSendRef = { at: 0 },
  } = {}
) {
  const allowedTypes = parseMediaTypes(env.MEDIA_TYPES);
  const includeReposts = String(env.INCLUDE_REPOSTS || 'false').toLowerCase() === 'true';
  const sendAsDocument = await getEffectiveSendAsDocument(db, env);
  const language = await getEffectiveLanguage(db, env);
  const recipients = await getRecipientsForAccount(db, env, username);
  const noRecipients = recipients.length === 0;
  const maxPages = Math.max(1, Number(env.MAX_PAGES_PER_POLL) || 1);
  const maxTweets = Math.max(1, Number(env.MAX_TWEETS_PER_RUN) || 5);
  const baseUrls = getFxBaseUrls(env);
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  const isNew = !(await hasAccount(db, username));
  const lastId = await getLastTweetId(db, username);

  const pageRes = await fetchUserMediaWithCursor(username, {
    baseUrls,
    includeReposts,
    maxPages: backfill > 0 ? Math.max(maxPages, 2) : maxPages,
    stopBeforeId: backfill > 0 || isNew ? null : lastId,
    autoExpandPages: backfill === 0 && !isNew,
    allowedTypes,
    fetchImpl: wrappedFetch,
  });
  const tweets = pageRes.tweets;

  if (!dryRun) {
    await recordCircuitSuccess(db, 'fx');
  }

  if (!tweets.length) {
    if (!dryRun && !isNew) {
      await recordAccountSuccess(db, username, {});
    }
    return {
      username,
      fetched: 0,
      deliveredTweets: 0,
      failedTweets: 0,
      baseline: false,
      deferred: false,
      noRecipients,
    };
  }

  const nonReposts = tweets.filter((t) => !t.isRepost);
  const newestNonRepost = nonReposts.length ? nonReposts[0].tweetId : null;
  const baselineBookmark = newestNonRepost || tweets[0].tweetId;
  const authorMeta = nonReposts[0]
    ? { xUserId: nonReposts[0].authorId || null, canonicalUsername: nonReposts[0].authorUsername || null }
    : {};

  if (isNew && backfill === 0) {
    const mediaKeys = tweets.flatMap((t) => t.media.map((m) => [t.tweetId, m.mediaId]));
    if (!dryRun) {
      await markBaseline(db, username, baselineBookmark, mediaKeys);
      if (authorMeta.xUserId || authorMeta.canonicalUsername) {
        await recordAccountSuccess(db, username, {
          lastTweetId: baselineBookmark,
          xUserId: authorMeta.xUserId,
          canonicalUsername: authorMeta.canonicalUsername,
        });
      }
    }
    return {
      username,
      fetched: tweets.length,
      deliveredTweets: 0,
      failedTweets: 0,
      baseline: true,
      deferred: false,
      noRecipients,
    };
  }

  if (backfill > 0) {
    if (isNew && !dryRun) {
      await recordAccountSuccess(db, username, {
        lastTweetId: baselineBookmark,
        xUserId: authorMeta.xUserId,
        canonicalUsername: authorMeta.canonicalUsername,
      });
    }
    const picked = [];
    for (const t of tweets) {
      const pendingByChat = await getPendingMediaByChat(db, t, recipients, { mode: 'backfill' });
      if (Object.keys(pendingByChat).length) picked.push([t, pendingByChat]);
      if (picked.length >= backfill) break;
    }
    picked.reverse();

    let deliveredTweets = 0;
    let failedTweets = 0;
    for (const [tweet, pendingByChat] of picked) {
      if (budget && !budget.canSpend(2)) break;
      const res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sendDelayMs,
        lastSendRef,
        refreshTweetFn: () =>
          fetchSingleStatus(username, tweet.tweetId, {
            baseUrls,
            allowedTypes,
            fetchImpl: wrappedFetch,
          }),
      });
      const outcome = await handleDeliveryOutcome(db, env, username, tweet, res, {
        dryRun,
        logger,
        fetchImpl,
      });
      if (Object.keys(res.delivered).length) {
        deliveredTweets++;
        if (!dryRun && outcome.deliveredMediaCount > 0) {
          await recordAccountSuccess(db, username, { incrementSent: outcome.deliveredMediaCount });
        }
      }
      if (res.failed.length) failedTweets++;
      if (res.authError || res.rateLimited) break;
    }
    return {
      username,
      fetched: tweets.length,
      deliveredTweets,
      failedTweets,
      baseline: false,
      deferred: false,
      noRecipients,
    };
  }

  const candidates = [];
  for (const t of tweets) {
    const pendingByChat = await getPendingMediaByChat(db, t, recipients, { mode: 'poll' });
    if (!Object.keys(pendingByChat).length) continue;
    if (t.isRepost || isNewerId(t.tweetId, lastId)) {
      candidates.push([t, pendingByChat]);
    }
  }
  candidates.sort((a, b) => (tweetIdBigInt(a[0].tweetId) > tweetIdBigInt(b[0].tweetId) ? 1 : -1));

  let highestCompleted = lastId;
  let deferred = false;
  let deliveredTweets = 0;
  let failedTweets = 0;
  let authError = null;
  let rateLimited = false;

  for (let i = 0; i < candidates.length; i++) {
    if (i >= maxTweets || (budget && !budget.canSpend(2))) {
      deferred = true;
      break;
    }
    const [tweet, pendingByChat] = candidates[i];
    let res;
    try {
      res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sendDelayMs,
        lastSendRef,
        refreshTweetFn: () =>
          fetchSingleStatus(username, tweet.tweetId, {
            baseUrls,
            allowedTypes,
            fetchImpl: wrappedFetch,
          }),
      });
    } catch (err) {
      if (err?.isBudgetExceeded) {
        deferred = true;
        break;
      }
      throw err;
    }

    const outcome = await handleDeliveryOutcome(db, env, username, tweet, res, {
      dryRun,
      logger,
      fetchImpl,
    });
    if (Object.keys(res.delivered).length) {
      deliveredTweets++;
      if (!dryRun && outcome.deliveredMediaCount > 0) {
        await recordAccountSuccess(db, username, { incrementSent: outcome.deliveredMediaCount });
      }
    }
    if (res.failed.length) {
      failedTweets++;
    }
    if (res.authError) {
      authError = res.authError;
      deferred = true;
      break;
    }
    if (res.rateLimited) {
      rateLimited = true;
      deferred = true;
      break;
    }
    // Failed tweets are safely persisted in retry_queue/dead_letter so we do NOT head-of-line block newer posts.
    if (!tweet.isRepost) {
      highestCompleted = newerId(highestCompleted, tweet.tweetId);
    }
  }

  const nextBookmark = deferred ? highestCompleted : newerId(highestCompleted, newestNonRepost);
  if (!dryRun) {
    await recordAccountSuccess(db, username, {
      lastTweetId: nextBookmark,
      xUserId: authorMeta.xUserId,
      canonicalUsername: authorMeta.canonicalUsername,
    });
  }

  return {
    username,
    fetched: tweets.length,
    deliveredTweets,
    failedTweets,
    baseline: false,
    deferred,
    noRecipients,
    rateLimited,
    authError: authError ? redactSecrets(authError.message, env) : null,
  };
}

export async function runPoll(
  env,
  { dryRun = false, backfill = 0, fetchImpl = fetch, source = 'cron', sendDelayMs = undefined } = {}
) {
  if (!dryRun && (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID)) {
    throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');
  }

  let db;
  try {
    db = await initStorage(env);
  } catch (err) {
    await sendAdminAlert(null, env, {
      alertKey: 'critical:DB_WRITE_FAIL',
      title: 'Cloudflare D1 initialization failed',
      detail: err.message,
      fetchImpl,
    });
    throw err;
  }

  const runId = makeRunId(source);
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const logger = createLogger({ env, runId, db });
  const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
  const lastSendRef = { at: 0 };

  const locked = await acquirePollLock(db, 'poll', runId, source, 90);
  if (!locked) {
    logger.log('INFO', 'poll', 'Skipped because another poll holds the lock');
    return { skipped: 'already_running', runId, results: [] };
  }

  const summary = {
    runId,
    source,
    startedAt,
    accountsTotal: 0,
    failedAccounts: [],
    fetched: 0,
    delivered: 0,
    failed: 0,
    deferred: 0,
  };

  try {
    const circuit = await getCircuitState(db, 'fx');
    if (circuit.state === 'open') {
      logger.log('WARN', 'circuit', `FxTwitter circuit open until ${circuit.openUntil}`, {
        errorCode: ErrorCodes.CIRCUIT_OPEN,
      });
      return { skipped: 'circuit_open', runId, openUntil: circuit.openUntil, results: [] };
    }

    // 1) Process due retry_queue items first
    if (!dryRun) {
      const retryOut = await processRetryQueue(db, env, {
        fetchImpl,
        budget,
        logger,
        sendDelayMs,
        lastSendRef,
      });
      summary.delivered += retryOut.succeeded;
      summary.failed += retryOut.failed;
      if (retryOut.authError || retryOut.rateLimited) {
        return { skipped: null, runId, retryOut, results: [] };
      }
    }

    // 2) Poll active accounts
    const accounts = await getPollableAccounts(db, env);
    summary.accountsTotal = accounts.length;
    const results = [];

    for (const username of accounts) {
      if (!budget.canSpend(3)) {
        summary.deferred++;
        results.push({ username, deferred: true, reason: ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED });
        break;
      }

      try {
        const r = await pollAccount(username, db, env, {
          dryRun,
          backfill,
          fetchImpl,
          budget,
          logger,
          sendDelayMs,
          lastSendRef,
        });
        results.push(r);
        summary.fetched += r.fetched || 0;
        summary.delivered += r.deliveredTweets || 0;
        summary.failed += r.failedTweets || 0;
        if (r.deferred) summary.deferred++;
        if (r.authError || r.rateLimited) break;
      } catch (err) {
        const errorCode = err?.errorCode || 'POLL_ERROR';
        const safeMsg = redactSecrets(err.message || err, env).slice(0, 300);
        summary.failedAccounts.push(normUser(username));
        results.push({ username, error: safeMsg, errorCode });

        if (!err?.isBudgetExceeded && !dryRun) {
          await logger.recordError({
            component: 'fx',
            accountKey: username,
            errorCode,
            reason: safeMsg,
          });

          if (
            errorCode === ErrorCodes.FX_5XX ||
            errorCode === ErrorCodes.FX_429_RATE_LIMIT ||
            errorCode === ErrorCodes.FX_TIMEOUT ||
            errorCode === ErrorCodes.FX_NETWORK
          ) {
            await recordCircuitFailure(db, 'fx', {
              threshold: Math.max(2, Number(env.CIRCUIT_THRESHOLD) || 3),
              cooldownSeconds: Math.max(60, Number(env.CIRCUIT_COOLDOWN_SECONDS) || 600),
            });
          }

          const failState = await recordAccountFailure(db, username, {
            errorCode,
            errorMessage: safeMsg,
            is404: errorCode === ErrorCodes.FX_404_NOT_FOUND || err?.status === 404,
            isPermanentBlock:
              errorCode === ErrorCodes.FX_403_SUSPENDED || errorCode === ErrorCodes.FX_403_PROTECTED,
          });

          if (failState.transitionedToBlocked) {
            await sendAdminAlert(db, env, {
              alertKey: `account_blocked:${normUser(username)}`,
              title: `Account @${username} requires attention (${failState.status})`,
              detail: `Error: ${errorCode}\nConsecutive errors: ${failState.consecutiveErrors} (404s: ${failState.consecutive404})\nNext retry: ${failState.nextPollAt || 'paused'}\nReason: ${safeMsg}`,
              fetchImpl,
            });
          }
        }

        if (err?.isBudgetExceeded) {
          summary.deferred++;
          break;
        }
      }
    }

    // 3) Advance any active resumable backfill jobs if budget remains
    const backfillResults = [];
    if (!dryRun && backfill === 0 && budget.canSpend(6)) {
      const jobs = await getActiveBackfillJobs(db, 1);
      for (const job of jobs) {
        if (!budget.canSpend(4)) break;
        try {
          const bfRes = await processBackfillJob(job, db, env, {
            fetchImpl,
            budget,
            logger,
            sendDelayMs,
            maxPerBatch: 3,
            lastSendRef,
          });
          backfillResults.push(bfRes);
          summary.delivered += bfRes.deliveredTweets || 0;
        } catch (err) {
          if (err?.isBudgetExceeded) break;
          await logger.recordError({
            component: 'backfill',
            accountKey: job.username,
            errorCode: err?.errorCode || 'BACKFILL_ERROR',
            reason: err.message,
          });
        }
      }
    }

    if (!dryRun) {
      await pruneSentMedia(db);
    }

    return { skipped: null, runId, results, backfillResults, subrequestsUsed: budget.used };
  } finally {
    summary.finishedAt = new Date().toISOString();
    summary.durationMs = Date.now() - startMs;
    summary.subrequestsUsed = budget.used;
    if (!dryRun) {
      try {
        await recordPollRun(db, summary);
      } catch (err) {
        logger.log('ERROR', 'storage', `Failed saving poll_run: ${err.message}`, {
          errorCode: ErrorCodes.DB_WRITE_FAIL,
        });
      }
    }
    await releasePollLock(db, 'poll', runId);
  }
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runPoll(env, { source: 'cron' }).then((outcome) => {
        console.log('Cron poll completed:', redactSecrets(JSON.stringify(outcome), env));
      })
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true });
    }

    if (url.pathname === '/webhook') {
      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method Not Allowed' }, { status: 405 });
      }
      const verified = await verifyTelegramWebhook(request, env);
      if (!verified.ok) {
        return Response.json({ ok: false, error: verified.error }, { status: verified.status });
      }
      try {
        await handleTelegramUpdate(verified.update, env, {
          ctx,
          runPollFn: runPoll,
          pollAccountFn: pollAccount,
        });
      } catch (err) {
        console.error('Webhook handling error:', redactSecrets(err.message, env));
      }
      return Response.json({ ok: true });
    }

    const auth = authorizeHttpRequest(request, env);
    if (!auth.ok) {
      return Response.json({ ok: false, error: auth.error }, { status: auth.status });
    }

    if (url.pathname === '/setup-webhook') {
      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method Not Allowed. Use POST.' }, { status: 405 });
      }
      try {
        const info = await setupTelegramWebhook(request, env);
        return Response.json({ ok: true, ...info });
      } catch (err) {
        return Response.json({ ok: false, error: redactSecrets(err.message, env) }, { status: 500 });
      }
    }

    if (url.pathname === '/status') {
      const db = await initStorage(env);
      return Response.json({
        ok: true,
        storage: 'd1',
        targetAccounts: await getEffectiveAccounts(db, env),
        recipientChats: await getEffectiveRecipients(db, env),
        recipientDetails: await listRecipientChats(db, env, { includeDisabled: true }),
        sendAsDocument: await getEffectiveSendAsDocument(db, env),
        language: await getEffectiveLanguage(db, env),
        accounts: await listAccountsMap(db),
        trackedMediaCount: await getTrackedMediaCount(db),
        circuitBreaker: await getCircuitState(db, 'fx'),
        retryQueueCount: await getRetryQueueCount(db),
        deadLetterCount: await getDeadLetterCount(db),
        activeBackfillJobs: (await getActiveBackfillJobs(db, 10)).length,
      });
    }

    if (url.pathname === '/logs') {
      const db = await initStorage(env);
      const type = url.searchParams.get('type') === 'runs' ? 'runs' : 'errors';
      const account = url.searchParams.get('account') || null;
      const code = url.searchParams.get('code') || null;
      const limit = Number(url.searchParams.get('limit') || 20);
      const entries = await queryLogs(db, { type, account, code, limit });
      return Response.json({ ok: true, type, entries });
    }

    if (url.pathname === '/export') {
      const db = await initStorage(env);
      const backup = await exportBackup(db, env);
      return new Response(JSON.stringify(backup, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="tw-to-tg-backup.json"',
        },
      });
    }

    if (url.pathname === '/restore') {
      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method Not Allowed. Use POST.' }, { status: 405 });
      }
      let payload;
      try {
        payload = await request.json();
      } catch {
        return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
      }
      const dryRun = url.searchParams.get('dry_run') === '1';
      try {
        const db = await initStorage(env);
        const result = await restoreBackup(db, payload, { dryRun });
        return Response.json(result);
      } catch (err) {
        return Response.json({ ok: false, error: redactSecrets(err.message, env) }, { status: 400 });
      }
    }

    if (url.pathname === '/run') {
      if (request.method !== 'POST') {
        return Response.json({ ok: false, error: 'Method Not Allowed. Use POST.' }, { status: 405 });
      }
      const backfill = Math.max(0, Number(url.searchParams.get('backfill') || 0));
      const dryRun = url.searchParams.get('dry_run') === '1';
      const outcome = await runPoll(env, { dryRun, backfill, source: 'http' });
      return Response.json({ ok: true, ...outcome });
    }

    return Response.json({
      ok: true,
      endpoints: [
        'GET /health',
        'GET /status (Header: X-Trigger-Key)',
        'GET /logs?type=errors|runs&account=&code=&limit=20 (Header: X-Trigger-Key)',
        'GET /export (Header: X-Trigger-Key)',
        'POST /run?backfill=0&dry_run=0 (Header: X-Trigger-Key)',
        'POST /restore?dry_run=1 (Header: X-Trigger-Key)',
        'POST /setup-webhook (Header: X-Trigger-Key)',
        'POST /webhook (Header: X-Telegram-Bot-Api-Secret-Token)',
      ],
    });
  },
};
