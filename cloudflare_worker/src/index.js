import { handleTelegramUpdate, isAuthorizedMessage, setupTelegramWebhook } from './bot.js';
import { describeError, isTransientErrorCode } from './error_ux.js';
import {
  getFxBaseUrls,
  getFxMirrorUrls,
  isNewerId,
  lookupProfileDetailed,
  tweetIdBigInt,
  videoCandidates,
} from './fx.js';
import { createLogger, sendAdminAlert } from './logger.js';
import {
  DEFAULT_CONTENT_TYPES,
  parseContentTypes,
} from './providers/contract.js';
import {
  areAllTimelineProvidersOpen,
  fetchSingleTweetDetailed,
  fetchSingleTweetWithFallback,
  fetchTimelineWithFallback,
  getAllProviderStates,
} from './providers/index.js';
import { ErrorCodes, SubrequestBudget, fetchWithTimeout } from './retry.js';
import {
  calculateResourceBudget,
  computeNextAdaptiveState,
  computeNextScheduledPollAt,
  getAdaptiveBounds,
  getCronTickMinutes,
} from './scheduler.js';
import {
  authorizeHttpRequest,
  extractTwimgVideoPath,
  redactSecrets,
  verifyDownloadRequest,
  verifyTelegramWebhook,
} from './security.js';
import {
  acquirePollLock,
  claimPendingTweet,
  clearBackfillRetryMeta,
  createOrUpdateBackfillJob,
  createTrackedD1,
  deletePendingTweet,
  deleteRetryItem,
  disableRecipientChat,
  enqueuePendingTweets,
  exportBackup,
  exportBackupTablePage,
  getAccountTweets7d,
  getActiveBackfillJobs,
  getCircuitState,
  getDeadLetterCount,
  getDefaultMediaTypes,
  getDuePendingTweets,
  getDueRetryItems,
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  getEffectiveSensitiveMode,
  getEffectiveTimezone,
  getEffectiveVideoConfig,
  getEffectiveWorkerPublicUrl,
  getGlobalPollIntervalSec,
  getLastTweetId,
  getPendingMediaByChat,
  getPendingTweetsCount,
  getPollRunStats,
  getPollableAccounts,
  getRecipientsForAccount,
  getRetryQueueCount,
  getTrackedMediaCount,
  hasAccount,
  hasPendingCronWork,
  initStorage,
  isBackfillJobDue,
  isTweetSeen,
  listAccountsMap,
  listMonitoredAccountsForPolling,
  listRecipientChats,
  markBaseline,
  markMedia,
  markMediaBatch,
  normUser,
  queryLogs,
  recordAccountDailyStat,
  recordAccountFailure,
  recordAccountSuccess,
  recordBackfillJobError,
  recordBackfillRetryBackoff,
  recordDailyD1Writes,
  recordPendingTweetFailure,
  recordPollRun,
  releasePendingTweetClaim,
  releasePollLock,
  resolveAccountRow,
  resolveChatMediaTypes,
  restoreBackup,
  runPeriodicMaintenance,
  touchAccountChecked,
  updateBackfillJobStatus,
  upsertRetryItem,
} from './storage.js';
import { callTelegram, deliverTweet } from './telegram.js';
import { formatLocalTime } from './time.js';
import { safeCallbackData } from './utils/callback.js';
import { escapeHtml } from './utils/html.js';

export function computeDynamicBackfillBatch(budgetRemaining, recipientCount = 1) {
  const chats = Math.max(1, Number(recipientCount) || 1);
  const safeRem = Number.isFinite(Number(budgetRemaining)) ? Math.max(0, Number(budgetRemaining)) : 0;
  const perTweetSubrequests = Math.max(2, chats * 2);
  const budgetCap = Math.floor(Math.max(0, safeRem - 4) / perTweetSubrequests);
  const telegramChatCap = Math.max(3, Math.floor(12 / chats));
  return Math.min(10, Math.max(3, Math.min(budgetCap, telegramChatCap)));
}

function formatBackfillPausedNotice(job, desc, lang = 'en', { exhausted = false } = {}) {
  const isVi = lang === 'vi';
  const user = escapeHtml(job.username || '');
  const delivered = Number(job.delivered_count) || 0;
  const requested = Number(job.requested_count) || 0;
  const lines = [
    isVi
      ? `<b>⏸ Kéo bù tạm dừng — @${user}</b> (${delivered}/${requested})`
      : `<b>⏸ Backfill paused — @${user}</b> (${delivered}/${requested})`,
    isVi
      ? `• Nguyên nhân: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]`
      : `• Cause: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]`,
  ];
  if (exhausted) {
    lines.push(
      isVi
        ? '• Đã tự thử lại nhiều lần nhưng vẫn lỗi nên bot tạm dừng để tránh tốn lượt.'
        : '• Paused automatically after repeated transient failures.'
    );
  }
  lines.push(`• ${escapeHtml(desc.advice)}`);
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: isVi ? '🔄 Thử lại ngay' : '🔄 Retry now', callback_data: safeCallbackData('bf:rt:', job.job_id) },
        { text: isVi ? '⏹ Hủy tác vụ' : '⏹ Cancel job', callback_data: safeCallbackData('bf:c:', job.job_id) },
      ],
    ],
  };
  return { text: lines.join('\n'), replyMarkup };
}

function formatBackfillDateShort(unixSec) {
  const ts = Number(unixSec) || 0;
  if (ts <= 0) return '';
  const d = new Date(ts * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = d.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function firstAdminChatId(env) {
  return String(env?.ADMIN_USER_ID || '')
    .split(',')
    .map((s) => s.trim())
    .find(Boolean) || '';
}

function formatBackfillCompletionNotice(bfRes, lang = 'en') {
  const user = escapeHtml(bfRes.username || '');
  const delivered = Number(bfRes.deliveredCount) || 0;
  const requested = Number(bfRes.requestedCount) || 0;
  const skipped = Number(bfRes.skippedTotal ?? bfRes.skippedAlreadySent) || 0;
  const reason = bfRes.completedReason || '';
  const chats = Array.isArray(bfRes.targetChatLabels) && bfRes.targetChatLabels.length
    ? escapeHtml(bfRes.targetChatLabels.join(', '))
    : '';
  const isVi = lang === 'vi';
  const reasonLabel = isVi
    ? reason === 'requested_met'
      ? 'đã đủ số lượng yêu cầu'
      : reason === 'timeline_exhausted'
        ? 'đã quét hết bài trên timeline X'
        : reason === 'no_pending_media'
          ? 'không còn bài chưa gửi trong kênh này'
          : 'hoàn tất'
    : reason === 'requested_met'
      ? 'requested count reached'
      : reason === 'timeline_exhausted'
        ? 'reached end of X timeline'
        : reason === 'no_pending_media'
          ? 'no pending media left for target chat(s)'
          : 'finished';

  const lines = [
    isVi
      ? `<b>✅ Kéo bù hoàn tất — @${user}</b>${chats ? ` → ${chats}` : ''}`
      : `<b>✅ Backfill completed — @${user}</b>${chats ? ` → ${chats}` : ''}`,
    isVi
      ? `• Đã gửi: <b>${delivered}/${requested}</b> bài (${reasonLabel})`
      : `• Delivered: <b>${delivered}/${requested}</b> tweet(s) (${reasonLabel})`,
  ];
  if (skipped > 0) {
    lines.push(
      isVi
        ? `• Đã bỏ qua: <b>${skipped}</b> bài đã có trong kênh${reason === 'no_pending_media' ? ` — dùng <code>/backfill @${user} ${requested} force</code> để gửi lại.` : ''}`
        : `• Skipped: <b>${skipped}</b> already delivered — ${reason === 'no_pending_media' ? `use <code>/backfill @${user} ${requested} force</code> to resend.` : 'avoiding duplicates.'}`
    );
  }
  return lines.join('\n');
}

const MAX_RESTORE_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

function getMaxRecipients(env) {
  const n = Number(env?.MAX_RECIPIENTS);
  return Number.isFinite(n) && n >= 1 ? Math.min(25, Math.floor(n)) : 10;
}

function parseBoolEnv(raw, fallback = false) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  return String(raw).trim().toLowerCase() === 'true';
}

function matchesKeywordFilters(tweet, accountObj) {
  const text = String(tweet?.text || '').toLowerCase();
  const block = Array.isArray(accountObj?.keywordBlock) ? accountObj.keywordBlock : [];
  if (block.length && block.some((kw) => kw && text.includes(kw))) {
    return false;
  }
  const allow = Array.isArray(accountObj?.keywordAllow) ? accountObj.keywordAllow : [];
  if (allow.length && !allow.some((kw) => kw && text.includes(kw))) {
    return false;
  }
  return true;
}

function filterTweetForAccount(tweet, accountObj, allowedTypes, includeReposts, includeQuotes, includeReplies = false) {
  if (!tweet) return null;
  if (tweet.isRepost && !includeReposts) return null;
  if (tweet.isReply && !includeReplies) return null;
  if (!matchesKeywordFilters(tweet, accountObj)) return null;
  const media = (tweet.media || []).filter((m) => {
    if (!allowedTypes.has(m.type)) return false;
    if (m.isQuoteMedia && !includeQuotes) return false;
    return true;
  });
  if (!media.length) return null;
  return { ...tweet, media };
}

function resolveIncludeReplies(accountObj, env) {
  if (accountObj?.includeReplies !== null && accountObj?.includeReplies !== undefined) {
    return Boolean(accountObj.includeReplies);
  }
  return parseBoolEnv(env?.INCLUDE_REPLIES, false);
}

function resolveEffectiveChatTypesForAccount(activeRecipientRows, targetChatIds, accountRow, globalDefaultTypes) {
  const baseDefault =
    globalDefaultTypes instanceof Set && globalDefaultTypes.size
      ? globalDefaultTypes
      : new Set(DEFAULT_CONTENT_TYPES);
  const byId = new Map((activeRecipientRows || []).map((c) => [String(c.chatId), c]));
  const chatMediaTypesMap = {};
  const unionTypes = new Set();

  for (const cid of targetChatIds || []) {
    const resolved = resolveChatMediaTypes(byId.get(String(cid)) || null, accountRow, baseDefault);
    chatMediaTypesMap[cid] = resolved;
    for (const t of resolved) unionTypes.add(t);
  }

  if (!unionTypes.size) {
    const accTypes = accountRow?.mediaTypesOverride
      ? parseContentTypes(accountRow.mediaTypesOverride, [...baseDefault])
      : baseDefault;
    for (const t of accTypes) unionTypes.add(t);
  }

  return { unionTypes, chatMediaTypesMap };
}

function newerId(a, b) {
  if (!a) return b;
  if (!b) return a;
  return isNewerId(a, b) ? a : b;
}

function pickNewestBookmark(tweets) {
  const nonReposts = (tweets || []).filter((t) => !t.isRepost);
  let newestNonRepost = null;
  let authorMeta = {};
  for (const t of nonReposts) {
    if (!newestNonRepost || isNewerId(t.tweetId, newestNonRepost)) {
      newestNonRepost = t.tweetId;
      authorMeta = { xUserId: t.authorId || null, canonicalUsername: t.authorUsername || null };
    }
  }
  let baselineBookmark = newestNonRepost;
  if (!baselineBookmark) {
    for (const t of tweets || []) {
      if (!baselineBookmark || isNewerId(t.tweetId, baselineBookmark)) {
        baselineBookmark = t.tweetId;
      }
    }
  }
  return { newestNonRepost, baselineBookmark, authorMeta };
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
    const batchEntries = [];
    for (const [chatId, mediaMap] of Object.entries(res.deliveredByChat || {})) {
      for (const [mid, st] of Object.entries(mediaMap)) {
        batchEntries.push({ username, tweetId: tweet.tweetId, mediaId: mid, status: st, chatId });
      }
    }
    if (batchEntries.length) {
      deliveredMediaCount = await markMediaBatch(db, batchEntries);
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
  {
    fetchImpl = fetch,
    budget = null,
    logger = null,
    sendDelayMs = undefined,
    lastSendRef = { at: 0 },
    videoConfig = null,
    runContext = null,
    workerPublicUrl = '',
    maxItems = 5,
    maxSubrequests = 0,
  } = {}
) {
  const due = await getDueRetryItems(db, Math.max(1, Number(maxItems) || 5));
  if (!due.length) return { processed: 0, succeeded: 0, failed: 0, rateLimited: false, authError: false, deferred: false };

  const startUsed = budget ? budget.used : 0;
  const sendAsDocument = runContext?.sendAsDocument ?? (await getEffectiveSendAsDocument(db, env));
  const language = runContext?.language ?? (await getEffectiveLanguage(db, env));
  const effVideoConfig = videoConfig || runContext?.videoConfig || (await getEffectiveVideoConfig(db, env));
  const effPublicUrl = workerPublicUrl || runContext?.workerPublicUrl || (await getEffectiveWorkerPublicUrl(db, env));
  const effRunContext = runContext || {
    largeVideoUploads: 0,
    maxLargeVideoUploads: effVideoConfig.maxLargeUploadsPerRun,
  };
  const includeAltText = parseBoolEnv(env.INCLUDE_ALT_TEXT, false);
  const defaultMediaTypes = runContext?.defaultMediaTypes ?? (await getDefaultMediaTypes(db, env));
  const activeRecipientRows = Array.isArray(runContext?.activeRecipients)
    ? runContext.activeRecipients
    : await listRecipientChats(db, env, { includeDisabled: false });
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let rateLimited = false;
  let authError = false;
  let deferred = false;

  for (const item of due) {
    if (budget && !budget.canSpend(2)) break;
    if (budget && maxSubrequests > 0 && budget.used - startUsed >= maxSubrequests) break;
    const tweet = item.payload;
    if (!tweet?.tweetId || !Array.isArray(tweet.media)) {
      await deleteRetryItem(db, item.tweetId);
      continue;
    }

    const accKey = item.accountKey || tweet.username;
    const accountRow = await resolveAccountRow(db, accKey);
    const sensitiveMode = await getEffectiveSensitiveMode(db, env, accountRow);
    const recipients = activeRecipientRows
      .filter((c) => c.allowedAccounts === null || (accKey && c.allowedAccounts.includes(normUser(accKey))))
      .map((c) => c.chatId);
    const { chatMediaTypesMap } = resolveEffectiveChatTypesForAccount(
      activeRecipientRows,
      recipients,
      accountRow,
      defaultMediaTypes
    );
    const pendingByChat = await getPendingMediaByChat(db, tweet, recipients, {
      mode: 'backfill',
      chatMediaTypesMap,
    });
    if (!Object.keys(pendingByChat).length) {
      await deleteRetryItem(db, item.tweetId);
      continue;
    }

    if (sensitiveMode === 'skip' && tweet.isSensitive) {
      for (const cid of Object.keys(pendingByChat)) {
        for (const m of pendingByChat[cid]) {
          await markMedia(db, accKey, tweet.tweetId, m.mediaId, 'skipped_nsfw', cid);
        }
      }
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
        sensitiveMode,
        includeAltText,
        sendDelayMs,
        lastSendRef,
        videoConfig: effVideoConfig,
        runContext: effRunContext,
        workerPublicUrl: effPublicUrl,
        budget,
        refreshTweetFn: () =>
          fetchSingleTweetWithFallback(tweet.username || accKey, tweet.tweetId, db, env, {
            allowedTypes,
            includeQuoteMedia: parseBoolEnv(env.INCLUDE_QUOTE_MEDIA, false),
            fetchImpl: wrappedFetch,
          }),
      });
      if (res.deferred && !res.failed.length) {
        deferred = true;
        if (Object.keys(res.deliveredByChat || {}).length) {
          await handleDeliveryOutcome(db, env, accKey, tweet, res, {
            dryRun: false,
            logger,
            fetchImpl,
            fromRetryQueue: false,
          });
        }
        break;
      }
      await handleDeliveryOutcome(db, env, accKey, tweet, res, {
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

  return { processed, succeeded, failed, rateLimited, authError, deferred };
}

export async function processPendingHydrations(
  db,
  env,
  {
    fetchImpl = fetch,
    budget = null,
    logger = null,
    sendDelayMs = undefined,
    lastSendRef = { at: 0 },
    videoConfig = null,
    runContext = null,
    workerPublicUrl = '',
    maxItems = 3,
    maxSubrequests = 0,
    claimOwner = null,
    leaseSeconds = 90,
  } = {}
) {
  const due = await getDuePendingTweets(db, Math.max(1, Number(maxItems) || 3));
  if (!due.length) {
    return { processed: 0, hydrated: 0, delivered: 0, dropped: 0, failed: 0, rateLimited: false, authError: false, deferred: false };
  }

  const owner = claimOwner || `pending_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const startUsed = budget ? budget.used : 0;
  const maxRetries = Math.max(1, Number(env?.MAX_PENDING_RETRIES) || 5);
  const sendAsDocument = runContext?.sendAsDocument ?? (await getEffectiveSendAsDocument(db, env));
  const language = runContext?.language ?? (await getEffectiveLanguage(db, env));
  const effVideoConfig = videoConfig || runContext?.videoConfig || (await getEffectiveVideoConfig(db, env));
  const effPublicUrl = workerPublicUrl || runContext?.workerPublicUrl || (await getEffectiveWorkerPublicUrl(db, env));
  const effRunContext = runContext || {
    largeVideoUploads: 0,
    maxLargeVideoUploads: effVideoConfig.maxLargeUploadsPerRun,
  };
  const includeAltText = parseBoolEnv(env.INCLUDE_ALT_TEXT, false);
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  let processed = 0;
  let hydrated = 0;
  let delivered = 0;
  let dropped = 0;
  let failed = 0;
  let rateLimited = false;
  let authError = false;
  let deferred = false;

  for (const item of due) {
    if (budget && !budget.canSpend(3)) break;
    if (budget && maxSubrequests > 0 && budget.used - startUsed >= maxSubrequests) break;

    const claimed = await claimPendingTweet(db, item.tweetId, owner, leaseSeconds);
    if (!claimed) continue;

    let shouldReleaseClaim = true;
    try {
      const accountRow = await resolveAccountRow(db, item.accountKey || item.username);
      if (!accountRow || !accountRow.isMonitored) {
        await deletePendingTweet(db, item.tweetId);
        shouldReleaseClaim = false;
        dropped++;
        continue;
      }
      if (accountRow.status === 'paused') {
        continue;
      }

      const defaultMediaTypes = runContext?.defaultMediaTypes ?? (await getDefaultMediaTypes(db, env));
      const activeRecipientRows = Array.isArray(runContext?.activeRecipients)
        ? runContext.activeRecipients
        : await listRecipientChats(db, env, { includeDisabled: false });
      const recipients = activeRecipientRows
        .filter((c) => c.allowedAccounts === null || (accountRow.accountKey && c.allowedAccounts.includes(accountRow.accountKey)))
        .map((c) => c.chatId);
      if (!recipients.length) {
        continue;
      }

      const { unionTypes: allowedTypes, chatMediaTypesMap } = resolveEffectiveChatTypesForAccount(
        activeRecipientRows,
        recipients,
        accountRow,
        defaultMediaTypes
      );
      const includeReplies = resolveIncludeReplies(accountRow, env);
      const includeReposts =
        accountRow.includeReposts !== null && accountRow.includeReposts !== undefined
          ? accountRow.includeReposts
          : parseBoolEnv(env.INCLUDE_REPOSTS, false);
      const includeQuotes =
        accountRow.includeQuotes !== null && accountRow.includeQuotes !== undefined
          ? accountRow.includeQuotes
          : parseBoolEnv(env.INCLUDE_QUOTE_MEDIA, false);
      const sensitiveMode = await getEffectiveSensitiveMode(db, env, accountRow);

      processed++;
      const hydrateRes = await fetchSingleTweetDetailed(accountRow.username || item.username, item.tweetId, db, env, {
        allowedTypes,
        includeQuoteMedia: includeQuotes,
        fetchImpl: wrappedFetch,
      });

      if (hydrateRes.status === 'no_media' || hydrateRes.status === 'not_found') {
        await deletePendingTweet(db, item.tweetId);
        shouldReleaseClaim = false;
        dropped++;
        continue;
      }

      if (hydrateRes.status !== 'ok' || !hydrateRes.tweet) {
        failed++;
        const failState = await recordPendingTweetFailure(db, item, {
          errorCode: hydrateRes.errorCode || ErrorCodes.PROVIDER_ALL_FAILED,
          error: hydrateRes.error || 'Pending hydration failed',
          maxRetries,
        });
        shouldReleaseClaim = false;
        if (failState.movedToDlq) {
          await sendAdminAlert(db, env, {
            alertKey: `dlq:${item.tweetId}`,
            title: `Pending tweet moved to DLQ (@${accountRow.username})`,
            detail: `Tweet ${item.tweetId} failed hydration ${failState.retryCount} times.\nLast error: ${hydrateRes.errorCode || 'ERR'} — ${hydrateRes.error || ''}\nUse /retry ${item.tweetId} to re-queue hydration.`,
            fetchImpl,
          });
        }
        continue;
      }

      hydrated++;
      const tweet = filterTweetForAccount(hydrateRes.tweet, accountRow, allowedTypes, includeReposts, includeQuotes, includeReplies);
      if (!tweet) {
        await deletePendingTweet(db, item.tweetId);
        shouldReleaseClaim = false;
        dropped++;
        continue;
      }

      const pendingByChat = await getPendingMediaByChat(db, tweet, recipients, {
        mode: 'poll',
        chatMediaTypesMap,
      });
      if (!Object.keys(pendingByChat).length) {
        await deletePendingTweet(db, item.tweetId);
        shouldReleaseClaim = false;
        continue;
      }

      if (sensitiveMode === 'skip' && tweet.isSensitive) {
        for (const cid of Object.keys(pendingByChat)) {
          for (const m of pendingByChat[cid]) {
            await markMedia(db, accountRow.accountKey, tweet.tweetId, m.mediaId, 'skipped_nsfw', cid);
          }
        }
        await deletePendingTweet(db, item.tweetId);
        shouldReleaseClaim = false;
        continue;
      }

      const res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun: false,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sensitiveMode,
        includeAltText,
        sendDelayMs,
        lastSendRef,
        videoConfig: effVideoConfig,
        runContext: effRunContext,
        workerPublicUrl: effPublicUrl,
        budget,
        refreshTweetFn: () =>
          fetchSingleTweetWithFallback(accountRow.username || item.username, tweet.tweetId, db, env, {
            allowedTypes,
            includeQuoteMedia: includeQuotes,
            fetchImpl: wrappedFetch,
          }),
      });

      if (res.deferred && !res.failed.length) {
        deferred = true;
        if (Object.keys(res.deliveredByChat || {}).length) {
          const partialOutcome = await handleDeliveryOutcome(db, env, accountRow.accountKey, tweet, res, {
            dryRun: false,
            logger,
            fetchImpl,
          });
          if (partialOutcome.deliveredMediaCount > 0) {
            await recordAccountSuccess(db, accountRow.accountKey, {
              incrementSent: partialOutcome.deliveredMediaCount,
              canonicalUsername: accountRow.username,
            });
          }
        }
        // Keep pending_tweets row intact so deferred chats are processed on the next run.
        break;
      }

      // Persist delivered chats and retry_queue entries BEFORE deleting pending_tweets.
      // If handleDeliveryOutcome throws (e.g. D1 write error on retry_queue), pending_tweets is preserved!
      const outcome = await handleDeliveryOutcome(db, env, accountRow.accountKey, tweet, res, {
        dryRun: false,
        logger,
        fetchImpl,
      });
      if (outcome.deliveredMediaCount > 0) {
        await recordAccountSuccess(db, accountRow.accountKey, {
          incrementSent: outcome.deliveredMediaCount,
          canonicalUsername: accountRow.username,
        });
      }
      await deletePendingTweet(db, item.tweetId);
      shouldReleaseClaim = false;

      if (res.authError) {
        authError = true;
        break;
      }
      if (res.failed.length) {
        failed++;
      } else {
        delivered++;
      }
      if (res.rateLimited) {
        rateLimited = true;
        break;
      }
    } catch (err) {
      if (err?.isBudgetExceeded) {
        break;
      }
      failed++;
      if (logger) {
        await logger.recordError({
          component: 'pending',
          accountKey: item.accountKey,
          tweetId: item.tweetId,
          errorCode: err?.errorCode || 'PENDING_ERROR',
          reason: redactSecrets(err?.message || String(err), env),
        });
      }
    } finally {
      if (shouldReleaseClaim) {
        await releasePendingTweetClaim(db, item.tweetId, owner).catch(() => {});
      }
    }
  }

  return { processed, hydrated, delivered, dropped, failed, rateLimited, authError, deferred };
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
    maxDurationMs = 0,
    includeBaseline = true,
    force = undefined,
    runId = null,
    allowLookahead = true,
    lastSendRef = { at: 0 },
    videoConfig = null,
    runContext = null,
    workerPublicUrl = '',
  } = {}
) {
  const startMs = Date.now();
  const accountKey = job.account_key || normUser(job.username);
  const accountRow = await resolveAccountRow(db, accountKey);
  const defaultMediaTypes = runContext?.defaultMediaTypes ?? (await getDefaultMediaTypes(db, env));
  const includeReplies = resolveIncludeReplies(accountRow, env);
  const includeReposts =
    accountRow?.includeReposts !== null && accountRow?.includeReposts !== undefined
      ? accountRow.includeReposts
      : parseBoolEnv(env.INCLUDE_REPOSTS, false);
  const includeQuotes =
    accountRow?.includeQuotes !== null && accountRow?.includeQuotes !== undefined
      ? accountRow.includeQuotes
      : parseBoolEnv(env.INCLUDE_QUOTE_MEDIA, false);
  const includeAltText = parseBoolEnv(env.INCLUDE_ALT_TEXT, false);
  const sendAsDocument = runContext?.sendAsDocument ?? (await getEffectiveSendAsDocument(db, env));
  const language = runContext?.language ?? (await getEffectiveLanguage(db, env));
  const sensitiveMode =
    accountRow && (accountRow.sensitiveMode || accountRow.sensitive_mode)
      ? await getEffectiveSensitiveMode(db, env, accountRow)
      : runContext?.sensitiveMode ?? (await getEffectiveSensitiveMode(db, env, accountRow));
  const effVideoConfig = videoConfig || runContext?.videoConfig || (await getEffectiveVideoConfig(db, env));
  const effPublicUrl = workerPublicUrl || runContext?.workerPublicUrl || (await getEffectiveWorkerPublicUrl(db, env));
  const effRunContext = runContext || {
    largeVideoUploads: 0,
    maxLargeVideoUploads: effVideoConfig.maxLargeUploadsPerRun,
  };
  const recipientDetails = Array.isArray(runContext?.activeRecipients)
    ? runContext.activeRecipients
    : await listRecipientChats(db, env, { includeDisabled: false }).catch(() => []);
  const recipients = recipientDetails
    .filter((c) => c.allowedAccounts === null || (accountKey && c.allowedAccounts.includes(accountKey)))
    .map((c) => c.chatId);
  const { unionTypes: allowedTypes, chatMediaTypesMap } = resolveEffectiveChatTypesForAccount(
    recipientDetails,
    recipients,
    accountRow,
    defaultMediaTypes
  );
  const recipientLabelMap = new Map(
    recipientDetails.map((c) => [String(c.chatId), c.topicTitle ? `${c.title || c.chatId} › ${c.topicTitle}` : c.title || String(c.chatId)])
  );
  const targetChatLabels = recipients.map((cid) => recipientLabelMap.get(String(cid)) || String(cid));
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  const jobId = job.job_id || job.jobId || `bf_${Date.now()}_${accountKey}`;
  const username = accountRow?.username && accountRow.username.toLowerCase() !== accountKey
    ? accountRow.username
    : job.username || accountRow?.username;
  const requested = Math.max(1, Number(job.requested_count ?? job.requestedCount) || 2);
  let deliveredCount = Math.max(0, Number(job.delivered_count ?? job.deliveredCount) || 0);
  let cursor = job.cursor || null;
  const forceResend =
    force !== undefined ? Boolean(force) : Boolean(job.forceResend ?? Number(job.force_resend));
  const notifyChatId =
    job.notifyChatId !== undefined
      ? job.notifyChatId
        ? String(job.notifyChatId)
        : null
      : job.notify_chat_id
        ? String(job.notify_chat_id)
        : null;
  const prevSkipped = Math.max(0, Number(job.skipped_count ?? job.skippedCount) || 0);
  const remaining = Math.max(0, requested - deliveredCount);
  const safeMaxPerBatch =
    Number.isFinite(Number(maxPerBatch)) && Number(maxPerBatch) >= 1 ? Math.floor(Number(maxPerBatch)) : 5;
  const batchLimit = Math.min(remaining, safeMaxPerBatch);

  if (!recipients.length) {
    if (!dryRun) {
      await createOrUpdateBackfillJob(db, {
        jobId,
        username,
        requestedCount: requested,
        deliveredCount,
        cursor,
        status: 'paused',
        lastError: 'No active recipient chats subscribed to this account',
        createdAt: job.created_at || job.createdAt,
        notifyChatId,
        forceResend,
        skippedCount: prevSkipped,
      });
    }
    return {
      jobId,
      username,
      fetched: 0,
      deliveredTweets: 0,
      deliveredCount,
      requestedCount: requested,
      remaining,
      skippedAlreadySent: 0,
      skippedTotal: prevSkipped,
      skippedFiltered: 0,
      skippedNsfw: 0,
      targetChatLabels,
      status: 'paused',
      noRecipients: true,
      hasMore: false,
      forceResend,
      notifyChatId,
    };
  }

  if (batchLimit === 0) {
    if (!dryRun) {
      await createOrUpdateBackfillJob(db, {
        jobId,
        username,
        requestedCount: requested,
        deliveredCount,
        cursor,
        status: 'done',
        notifyChatId,
        forceResend,
        skippedCount: prevSkipped,
        completedReason: 'requested_met',
      });
    }
    return {
      jobId,
      username,
      deliveredTweets: 0,
      deliveredCount,
      requestedCount: requested,
      fetched: 0,
      status: 'done',
      remaining: 0,
      skippedAlreadySent: 0,
      skippedTotal: prevSkipped,
      skippedFiltered: 0,
      skippedNsfw: 0,
      targetChatLabels,
      completedReason: 'requested_met',
      hasMore: false,
      forceResend,
      notifyChatId,
    };
  }

  const collectPendingFromPage = async (rawTweets) => {
    const list = [];
    let alreadySent = 0;
    let filtered = 0;
    let nsfw = 0;
    for (const rawTweet of rawTweets || []) {
      const t = filterTweetForAccount(rawTweet, accountRow, allowedTypes, includeReposts, includeQuotes, includeReplies);
      if (!t) {
        filtered++;
        continue;
      }
      const pendingByChat = await getPendingMediaByChat(db, t, recipients, {
        mode: 'backfill',
        includeBaseline,
        force: forceResend,
        chatMediaTypesMap,
      });
      if (!Object.keys(pendingByChat).length) {
        alreadySent++;
        continue;
      }

      if (sensitiveMode === 'skip' && t.isSensitive) {
        nsfw++;
        if (!dryRun) {
          for (const cid of Object.keys(pendingByChat)) {
            for (const m of pendingByChat[cid]) {
              await markMedia(db, accountKey, t.tweetId, m.mediaId, 'skipped_nsfw', cid);
            }
          }
        }
        continue;
      }
      list.push([t, pendingByChat]);
    }
    return { list, alreadySent, filtered, nsfw };
  };

  let deliveredTweets = 0;
  let stoppedEarly = false;
  let lastError = null;
  let newestSentTs = 0;
  let oldestSentTs = 0;

  const deliverPickedBatch = async (pickedList) => {
    let attempted = 0;
    for (const [tweet, pendingByChat] of pickedList) {
      if (maxDurationMs > 0 && deliveredTweets > 0 && Date.now() - startMs >= maxDurationMs) {
        stoppedEarly = true;
        break;
      }
      if (budget && !budget.canSpend(2)) {
        stoppedEarly = true;
        break;
      }
      attempted++;
      const res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sensitiveMode,
        includeAltText,
        sendDelayMs,
        lastSendRef,
        videoConfig: effVideoConfig,
        runContext: effRunContext,
        workerPublicUrl: effPublicUrl,
        budget,
        refreshTweetFn: () =>
          fetchSingleTweetWithFallback(username, tweet.tweetId, db, env, {
            allowedTypes,
            includeQuoteMedia: includeQuotes,
            fetchImpl: wrappedFetch,
            dryRun,
          }),
      });
      const outcome = await handleDeliveryOutcome(db, env, accountKey, tweet, res, {
        dryRun,
        logger,
        fetchImpl,
      });
      if (res.deferred) {
        stoppedEarly = true;
        break;
      }
      if (Object.keys(res.delivered).length) {
        deliveredTweets++;
        deliveredCount++;
        const ts = Number(tweet.createdTimestamp) || 0;
        if (ts > 0) {
          if (!newestSentTs || ts > newestSentTs) newestSentTs = ts;
          if (!oldestSentTs || ts < oldestSentTs) oldestSentTs = ts;
        }
        if (!dryRun && outcome.deliveredMediaCount > 0) {
          await recordAccountSuccess(db, accountKey, { incrementSent: outcome.deliveredMediaCount, canonicalUsername: username });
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
    return attempted;
  };

  const pageRes = await fetchTimelineWithFallback(
    {
      accountKey,
      username,
      xUserId: accountRow?.xUserId || null,
      status: accountRow?.status || 'active',
      lastSuccessAt: accountRow?.lastSuccessAt || null,
      consecutiveErrors: accountRow?.consecutiveErrors || 0,
    },
    db,
    env,
    {
      includeReposts,
      includeQuoteMedia: includeQuotes,
      maxPages: 1,
      startCursor: cursor,
      allowedTypes,
      fetchImpl: wrappedFetch,
      dryRun,
      seenCheckFn: (tid) => isTweetSeen(db, tid),
      runId,
    }
  );

  let totalFetched = pageRes.tweets.length;
  // Seed last_tweet_id on page 1 when an account has no bookmark yet so subsequent cron polls
  // never mistake undelivered older timeline posts for brand-new tweets.
  if (!cursor && !dryRun && pageRes.tweets.length > 0) {
    const existingLastId = accountRow?.lastTweetId || (await getLastTweetId(db, accountKey));
    if (!existingLastId) {
      const { baselineBookmark, authorMeta } = pickNewestBookmark(pageRes.tweets);
      if (baselineBookmark) {
        await recordAccountSuccess(db, accountKey, {
          lastTweetId: baselineBookmark,
          xUserId: authorMeta.xUserId,
          canonicalUsername: authorMeta.canonicalUsername || username,
        });
      }
    }
  }
  const p1 = await collectPendingFromPage(pageRes.tweets);
  let skippedAlreadySent = p1.alreadySent;
  let skippedFiltered = p1.filtered;
  let skippedNsfw = p1.nsfw;

  const picked = p1.list.slice(0, batchLimit);
  await deliverPickedBatch(picked);
  let remainingPendingOnPage = Math.max(0, p1.list.length - (stoppedEarly ? deliveredTweets : picked.length));

  let nextCursor = !stoppedEarly && remainingPendingOnPage === 0 ? pageRes.nextCursor : cursor;
  let hasExhaustedCursor = !nextCursor && !stoppedEarly && remainingPendingOnPage === 0;

  // Non-fatal 1-page lookahead when page 1 had fewer pending items than batchLimit
  // so empty-tail cursors close immediately instead of wasting an extra cron tick.
  if (
    !stoppedEarly &&
    remainingPendingOnPage === 0 &&
    deliveredCount < requested &&
    deliveredTweets < batchLimit &&
    Boolean(pageRes.nextCursor) &&
    allowLookahead &&
    (!budget || budget.canSpend(6)) &&
    (maxDurationMs <= 0 || Date.now() - startMs < maxDurationMs)
  ) {
    try {
      const page2Res = await fetchTimelineWithFallback(
        {
          accountKey,
          username,
          xUserId: accountRow?.xUserId || null,
          status: accountRow?.status || 'active',
          lastSuccessAt: accountRow?.lastSuccessAt || null,
          consecutiveErrors: accountRow?.consecutiveErrors || 0,
        },
        db,
        env,
        {
          includeReposts,
          includeQuoteMedia: includeQuotes,
          maxPages: 1,
          startCursor: pageRes.nextCursor,
          allowedTypes,
          fetchImpl: wrappedFetch,
          dryRun,
          seenCheckFn: (tid) => isTweetSeen(db, tid),
          runId,
        }
      );
      totalFetched += page2Res.tweets.length;
      const p2 = await collectPendingFromPage(page2Res.tweets);
      skippedAlreadySent += p2.alreadySent;
      skippedFiltered += p2.filtered;
      skippedNsfw += p2.nsfw;

      if (p2.list.length === 0) {
        if (!page2Res.nextCursor) {
          nextCursor = null;
          hasExhaustedCursor = true;
        } else {
          nextCursor = page2Res.nextCursor;
        }
      } else {
        const cap2 = Math.min(requested - deliveredCount, batchLimit - deliveredTweets);
        const picked2 = p2.list.slice(0, Math.max(0, cap2));
        const deliveredBefore2 = deliveredTweets;
        await deliverPickedBatch(picked2);
        const deliveredOn2 = deliveredTweets - deliveredBefore2;
        const leftOn2 = Math.max(0, p2.list.length - (stoppedEarly ? deliveredOn2 : picked2.length));
        remainingPendingOnPage = leftOn2;
        // Only advance cursor to next page when we actually drained page 2, or keep page 2's cursor
        if (!stoppedEarly && leftOn2 === 0) {
          nextCursor = page2Res.nextCursor;
          hasExhaustedCursor = !nextCursor;
        } else {
          nextCursor = pageRes.nextCursor;
          hasExhaustedCursor = false;
        }
      }
    } catch (lookErr) {
      // Non-fatal: preserve page 1 progress and nextCursor for the next cron tick
      if (logger) {
        logger.log('WARN', 'backfill', `Lookahead failed for @${username}: ${redactSecrets(lookErr.message, env)}`);
      }
      nextCursor = pageRes.nextCursor;
      hasExhaustedCursor = false;
    }
  }

  const done = deliveredCount >= requested || (!stoppedEarly && remainingPendingOnPage === 0 && hasExhaustedCursor);
  const nextStatus = done ? 'done' : 'running';
  const skippedTotal = prevSkipped + skippedAlreadySent;
  const completedReason = !done
    ? null
    : deliveredCount >= requested
      ? 'requested_met'
      : deliveredCount === 0 && skippedTotal > 0
        ? 'no_pending_media'
        : 'timeline_exhausted';

  if (!dryRun) {
    await createOrUpdateBackfillJob(db, {
      jobId,
      username,
      requestedCount: requested,
      deliveredCount,
      cursor: done ? null : nextCursor,
      status: nextStatus,
      lastError,
      createdAt: job.created_at || job.createdAt,
      notifyChatId,
      forceResend,
      skippedCount: skippedTotal,
      completedReason,
    });
  }

  return {
    jobId,
    username,
    fetched: totalFetched,
    deliveredTweets,
    deliveredCount,
    requestedCount: requested,
    remaining: Math.max(0, requested - deliveredCount),
    remainingPendingOnPage,
    skippedAlreadySent,
    skippedTotal,
    skippedFiltered,
    skippedNsfw,
    newestSentAt: newestSentTs ? formatBackfillDateShort(newestSentTs) : null,
    oldestSentAt: oldestSentTs ? formatBackfillDateShort(oldestSentTs) : null,
    targetChatLabels,
    completedReason,
    status: nextStatus,
    hasMore: Boolean(nextCursor || remainingPendingOnPage > 0) && !done,
    forceResend,
    notifyChatId,
    provider: pageRes.provider || 'fxtwitter',
  };
}

export async function pollAccount(
  accountOrUsername,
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
    videoConfig = null,
    runContext = null,
    workerPublicUrl = '',
    globalIntervalSec = null,
    interactive = false,
    singleAccountInteractive = false,
    source = 'cron',
    runId = null,
  } = {}
) {
  const inputObj = typeof accountOrUsername === 'object' && accountOrUsername !== null ? accountOrUsername : null;
  const lookupName = inputObj ? inputObj.accountKey || inputObj.username : accountOrUsername;
  const accountRow = await resolveAccountRow(db, lookupName);
  const accountKey = accountRow?.accountKey || normUser(inputObj?.accountKey || lookupName);
  const username = accountRow?.username || inputObj?.username || String(lookupName || '').trim().replace(/^@+/, '');
  const xUserId = accountRow?.xUserId || inputObj?.xUserId || null;

  const effGlobalInterval = globalIntervalSec ?? (await getGlobalPollIntervalSec(db, env));
  const adaptiveBounds = getAdaptiveBounds(env);
  const effPollMode = accountRow?.pollMode || inputObj?.pollMode || 'global';
  const effFixedSec = accountRow?.pollIntervalSec || inputObj?.pollIntervalSec || null;
  const effAdaptiveSec = accountRow?.adaptiveIntervalSec ?? inputObj?.adaptiveIntervalSec ?? null;
  const effEmptyStreak = Number(accountRow?.emptyPollsStreak ?? inputObj?.emptyPollsStreak) || 0;
  const isManualCheck = source !== 'cron';
  const effectiveIntervalSec =
    effPollMode === 'fixed' && effFixedSec > 0
      ? effFixedSec
      : effPollMode === 'adaptive'
        ? Math.max(adaptiveBounds.minSec, Math.min(adaptiveBounds.maxSec, effAdaptiveSec || adaptiveBounds.minSec))
        : effGlobalInterval;
  const nextScheduledPollAt = computeNextScheduledPollAt(effectiveIntervalSec);

  const finalizePollSchedule = async ({ hadNewTweets, deferredFlag = false }) => {
    if (effPollMode !== 'adaptive') {
      return {
        nextScheduledPollAt: deferredFlag ? null : nextScheduledPollAt,
        emptyPollsStreak: undefined,
        adaptiveIntervalSec: undefined,
      };
    }
    if (deferredFlag && !hadNewTweets) {
      return {
        nextScheduledPollAt: null,
        emptyPollsStreak: undefined,
        adaptiveIntervalSec: undefined,
      };
    }
    const tweets7d = hadNewTweets ? 0 : await getAccountTweets7d(db, accountKey);
    const nextAdaptive = computeNextAdaptiveState({
      currentStreak: effEmptyStreak,
      currentIntervalSec: effAdaptiveSec,
      hadNewTweets,
      tweets7d,
      isManualCheck,
      minSec: adaptiveBounds.minSec,
      maxSec: adaptiveBounds.maxSec,
    });
    return {
      nextScheduledPollAt: deferredFlag ? null : computeNextScheduledPollAt(nextAdaptive.nextIntervalSec),
      emptyPollsStreak: nextAdaptive.nextStreak,
      adaptiveIntervalSec: nextAdaptive.nextIntervalSec,
    };
  };

  const defaultMediaTypes = runContext?.defaultMediaTypes ?? (await getDefaultMediaTypes(db, env));
  const includeReplies = resolveIncludeReplies(accountRow, env);
  const includeReposts =
    accountRow?.includeReposts !== null && accountRow?.includeReposts !== undefined
      ? accountRow.includeReposts
      : parseBoolEnv(env.INCLUDE_REPOSTS, false);
  const includeQuotes =
    accountRow?.includeQuotes !== null && accountRow?.includeQuotes !== undefined
      ? accountRow.includeQuotes
      : parseBoolEnv(env.INCLUDE_QUOTE_MEDIA, false);
  const includeAltText = parseBoolEnv(env.INCLUDE_ALT_TEXT, false);
  const sendAsDocument = runContext?.sendAsDocument ?? (await getEffectiveSendAsDocument(db, env));
  const language = runContext?.language ?? (await getEffectiveLanguage(db, env));
  const sensitiveMode =
    accountRow && (accountRow.sensitiveMode || accountRow.sensitive_mode)
      ? await getEffectiveSensitiveMode(db, env, accountRow)
      : runContext?.sensitiveMode ?? (await getEffectiveSensitiveMode(db, env, accountRow));
  const effVideoConfig = videoConfig || runContext?.videoConfig || (await getEffectiveVideoConfig(db, env));
  const effPublicUrl = workerPublicUrl || runContext?.workerPublicUrl || (await getEffectiveWorkerPublicUrl(db, env));
  const effRunContext = runContext || {
    largeVideoUploads: 0,
    maxLargeVideoUploads: effVideoConfig.maxLargeUploadsPerRun,
  };
  const activeRecipientRows = Array.isArray(runContext?.activeRecipients)
    ? runContext.activeRecipients
    : await listRecipientChats(db, env, { includeDisabled: false });
  const recipients = activeRecipientRows
    .filter((c) => c.allowedAccounts === null || (accountKey && c.allowedAccounts.includes(accountKey)))
    .map((c) => c.chatId);
  const { unionTypes: allowedTypes, chatMediaTypesMap } = resolveEffectiveChatTypesForAccount(
    activeRecipientRows,
    recipients,
    accountRow,
    defaultMediaTypes
  );
  const noRecipients = recipients.length === 0;
  const maxPages = Math.max(1, Number(env.MAX_PAGES_PER_POLL) || 1);
  const maxTweets = Math.max(1, Number(env.MAX_TWEETS_PER_RUN) || 5);
  const wrappedFetch = budget ? budget.wrapFetch(fetchImpl) : fetchImpl;

  const isNew = !(await hasAccount(db, accountKey));
  const lastId = await getLastTweetId(db, accountKey);
  const needsBaseline = isNew || !lastId;

  // Early skip when account has 0 active recipients (#5): avoid wasting subrequests, NEVER advance last_tweet_id,
  // and STILL advance next_scheduled_poll_at so Zero-Write Idle Fast Path stays effective!
  if (!isNew && backfill === 0 && noRecipients) {
    if (!dryRun) {
      await touchAccountChecked(db, accountKey, { nextScheduledPollAt });
    }
    return {
      username,
      accountKey,
      fetched: 0,
      deliveredTweets: 0,
      failedTweets: 0,
      baseline: false,
      deferred: false,
      noRecipients: true,
      skipped: 'no_recipients',
    };
  }

  const pageRes = await fetchTimelineWithFallback(
    {
      accountKey,
      username,
      xUserId,
      status: accountRow?.status || inputObj?.status || 'active',
      lastSuccessAt: accountRow?.lastSuccessAt || inputObj?.lastSuccessAt || null,
      consecutiveErrors: Number(accountRow?.consecutiveErrors ?? inputObj?.consecutiveErrors) || 0,
    },
    db,
    env,
    {
      includeReposts,
      includeQuoteMedia: includeQuotes,
      maxPages: backfill > 0 ? Math.max(maxPages, 2) : maxPages,
      stopBeforeId: backfill > 0 || needsBaseline ? null : lastId,
      autoExpandPages: backfill === 0 && !needsBaseline,
      allowedTypes,
      fetchImpl: wrappedFetch,
      dryRun,
      seenCheckFn: (tid) => isTweetSeen(db, tid),
      interactive,
      singleAccountInteractive,
      runId,
    }
  );
  const tweets = pageRes.tweets;
  const providerUsed = pageRes.provider || 'fxtwitter';
  const pendingIdsToEnqueue =
    !dryRun && !needsBaseline && backfill === 0 && Array.isArray(pageRes.pendingIds) ? pageRes.pendingIds : [];

  // Persist-Before-Bookmark (fail-closed): enqueue pending RSS IDs BEFORE advancing last_tweet_id.
  // If enqueuePendingTweets fails, throw so the bookmark is NOT advanced and IDs are never lost.
  if (pendingIdsToEnqueue.length) {
    await enqueuePendingTweets(
      db,
      pendingIdsToEnqueue.map((p) => ({
        tweetId: typeof p === 'string' ? p : p.tweetId,
        accountKey,
        username,
        sourceProvider: providerUsed,
        errorCode: typeof p === 'object' ? p.errorCode || null : null,
        error: typeof p === 'object' ? p.error || null : null,
      }))
    );
  }

  if (!tweets.length) {
    if (!dryRun && !isNew && backfill === 0) {
      const hadPending = pendingIdsToEnqueue.length > 0;
      const sched = await finalizePollSchedule({ hadNewTweets: hadPending, deferredFlag: false });
      await recordAccountSuccess(db, accountKey, {
        nextScheduledPollAt: sched.nextScheduledPollAt,
        emptyPollsStreak: sched.emptyPollsStreak,
        adaptiveIntervalSec: sched.adaptiveIntervalSec,
      });
      await recordAccountDailyStat(db, accountKey, { isEmpty: !hadPending });
    }
    return {
      username,
      accountKey,
      fetched: 0,
      newTweetsDetected: 0,
      deliveredTweets: 0,
      deliveredMedia: 0,
      failedTweets: 0,
      pendingQueued: pendingIdsToEnqueue.length,
      baseline: false,
      deferred: false,
      noRecipients,
      provider: providerUsed,
    };
  }

  const { newestNonRepost, baselineBookmark, authorMeta } = pickNewestBookmark(tweets);

  if (needsBaseline && backfill === 0) {
    const mediaKeys = tweets.flatMap((t) => t.media.map((m) => [t.tweetId, m.mediaId]));
    if (!dryRun) {
      await markBaseline(db, accountKey, baselineBookmark, mediaKeys);
      await recordAccountSuccess(db, accountKey, {
        lastTweetId: baselineBookmark,
        xUserId: authorMeta.xUserId,
        canonicalUsername: authorMeta.canonicalUsername,
        nextScheduledPollAt,
      });
    }
    return {
      username: authorMeta.canonicalUsername || username,
      accountKey,
      fetched: tweets.length,
      deliveredTweets: 0,
      failedTweets: 0,
      baseline: true,
      deferred: false,
      noRecipients,
      provider: providerUsed,
    };
  }

  if (backfill > 0) {
    if (needsBaseline && !dryRun) {
      await recordAccountSuccess(db, accountKey, {
        lastTweetId: baselineBookmark,
        xUserId: authorMeta.xUserId,
        canonicalUsername: authorMeta.canonicalUsername,
        nextScheduledPollAt,
      });
    }
    const picked = [];
    for (const rawTweet of tweets) {
      const t = filterTweetForAccount(rawTweet, accountRow, allowedTypes, includeReposts, includeQuotes, includeReplies);
      if (!t) continue;
      const pendingByChat = await getPendingMediaByChat(db, t, recipients, {
        mode: 'backfill',
        chatMediaTypesMap,
      });
      if (!Object.keys(pendingByChat).length) continue;
      if (sensitiveMode === 'skip' && t.isSensitive) {
        if (!dryRun) {
          const skipEntries = [];
          for (const cid of Object.keys(pendingByChat)) {
            for (const m of pendingByChat[cid]) {
              skipEntries.push({ username: accountKey, tweetId: t.tweetId, mediaId: m.mediaId, status: 'skipped_nsfw', chatId: cid });
            }
          }
          if (skipEntries.length) await markMediaBatch(db, skipEntries);
        }
        continue;
      }
      picked.push([t, pendingByChat]);
      if (picked.length >= backfill) break;
    }
    picked.reverse();

    let deliveredTweets = 0;
    let failedTweets = 0;
    let deferred = false;
    for (const [tweet, pendingByChat] of picked) {
      if (budget && !budget.canSpend(2)) {
        deferred = true;
        break;
      }
      const res = await deliverTweet(tweet, pendingByChat, env, {
        dryRun,
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language,
        sensitiveMode,
        includeAltText,
        sendDelayMs,
        lastSendRef,
        videoConfig: effVideoConfig,
        runContext: effRunContext,
        workerPublicUrl: effPublicUrl,
        budget,
        refreshTweetFn: () =>
          fetchSingleTweetWithFallback(username, tweet.tweetId, db, env, {
            allowedTypes,
            includeQuoteMedia: includeQuotes,
            fetchImpl: wrappedFetch,
            dryRun,
          }),
      });
      const outcome = await handleDeliveryOutcome(db, env, accountKey, tweet, res, {
        dryRun,
        logger,
        fetchImpl,
      });
      if (Object.keys(res.delivered).length) {
        deliveredTweets++;
        if (!dryRun && outcome.deliveredMediaCount > 0) {
          await recordAccountSuccess(db, accountKey, { incrementSent: outcome.deliveredMediaCount });
        }
      }
      if (res.failed.length) failedTweets++;
      if (res.deferred) {
        deferred = true;
        break;
      }
      if (res.authError || res.rateLimited) break;
    }
    return {
      username,
      accountKey,
      fetched: tweets.length,
      deliveredTweets,
      failedTweets,
      baseline: false,
      deferred,
      noRecipients,
      provider: providerUsed,
    };
  }

  const candidates = [];
  for (const rawTweet of tweets) {
    const t = filterTweetForAccount(rawTweet, accountRow, allowedTypes, includeReposts, includeQuotes, includeReplies);
    if (!t) continue;
    const pendingByChat = await getPendingMediaByChat(db, t, recipients, {
      mode: 'poll',
      chatMediaTypesMap,
    });
    if (!Object.keys(pendingByChat).length) continue;
    if (t.isRepost || isNewerId(t.tweetId, lastId)) {
      if (sensitiveMode === 'skip' && t.isSensitive) {
        if (!dryRun) {
          const skipEntries = [];
          for (const cid of Object.keys(pendingByChat)) {
            for (const m of pendingByChat[cid]) {
              skipEntries.push({ username: accountKey, tweetId: t.tweetId, mediaId: m.mediaId, status: 'skipped_nsfw', chatId: cid });
            }
          }
          if (skipEntries.length) await markMediaBatch(db, skipEntries);
        }
        continue;
      }
      candidates.push([t, pendingByChat]);
    }
  }
  candidates.sort((a, b) => (tweetIdBigInt(a[0].tweetId) > tweetIdBigInt(b[0].tweetId) ? 1 : -1));

  let highestCompleted = lastId;
  let deferred = false;
  let deliveredTweets = 0;
  let processedNewTweets = 0;
  let deliveredMedia = 0;
  let failedTweets = 0;
  let authError = null;
  let rateLimited = false;
  const newTweetsDetected = candidates.length;
  const hadNewTweets = newTweetsDetected > 0;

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
        sensitiveMode,
        includeAltText,
        sendDelayMs,
        lastSendRef,
        videoConfig: effVideoConfig,
        runContext: effRunContext,
        workerPublicUrl: effPublicUrl,
        budget,
        refreshTweetFn: () =>
          fetchSingleTweetWithFallback(username, tweet.tweetId, db, env, {
            allowedTypes,
            includeQuoteMedia: includeQuotes,
            fetchImpl: wrappedFetch,
            dryRun,
          }),
      });
    } catch (err) {
      if (err?.isBudgetExceeded) {
        deferred = true;
        break;
      }
      throw err;
    }

    const outcome = await handleDeliveryOutcome(db, env, accountKey, tweet, res, {
      dryRun,
      logger,
      fetchImpl,
    });
    deliveredMedia += outcome.deliveredMediaCount;
    if (Object.keys(res.delivered).length && !res.deferred) {
      deliveredTweets++;
      if (!dryRun && outcome.deliveredMediaCount > 0) {
        await recordAccountSuccess(db, accountKey, { incrementSent: outcome.deliveredMediaCount, canonicalUsername: username });
      }
    } else if (res.deferred && !dryRun && outcome.deliveredMediaCount > 0) {
      await recordAccountSuccess(db, accountKey, { incrementSent: outcome.deliveredMediaCount, canonicalUsername: username });
    }
    if (res.failed.length) {
      failedTweets++;
    }
    if (res.deferred) {
      // Do NOT advance highestCompleted past a deferred large-video tweet!
      deferred = true;
      break;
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
    processedNewTweets++;
    if (!tweet.isRepost) {
      highestCompleted = newerId(highestCompleted, tweet.tweetId);
    }
  }

  const nextBookmark = deferred ? highestCompleted : newerId(highestCompleted, newestNonRepost);
  if (!dryRun) {
    const sched = await finalizePollSchedule({ hadNewTweets, deferredFlag: deferred });
    await recordAccountSuccess(db, accountKey, {
      lastTweetId: nextBookmark,
      xUserId: authorMeta.xUserId,
      canonicalUsername: authorMeta.canonicalUsername,
      nextScheduledPollAt: sched.nextScheduledPollAt,
      emptyPollsStreak: sched.emptyPollsStreak,
      adaptiveIntervalSec: sched.adaptiveIntervalSec,
      lastNewTweetAt: hadNewTweets ? new Date().toISOString() : undefined,
    });
    if (!deferred || processedNewTweets > 0 || deliveredMedia > 0) {
      await recordAccountDailyStat(db, accountKey, {
        newTweets: processedNewTweets,
        mediaDelivered: deliveredMedia,
        isEmpty: !hadNewTweets && !deferred,
      });
    }
  }

  return {
    username: authorMeta.canonicalUsername || username,
    accountKey,
    fetched: tweets.length,
    newTweetsDetected,
    processedNewTweets,
    deliveredTweets,
    deliveredMedia,
    failedTweets,
    baseline: false,
    deferred,
    noRecipients,
    rateLimited,
    provider: providerUsed,
    authError: authError ? redactSecrets(authError.message, env) : null,
  };
}

export async function runPoll(
  env,
  {
    dryRun = false,
    backfill = 0,
    fetchImpl = fetch,
    source = 'cron',
    sendDelayMs = undefined,
    ignoreSchedule = undefined,
    interactive = undefined,
    maxDurationMs = 0,
  } = {}
) {
  if (!dryRun && (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID)) {
    throw new Error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID');
  }

  let rawDb;
  try {
    rawDb = await initStorage(env);
  } catch (err) {
    await sendAdminAlert(null, env, {
      alertKey: 'critical:DB_WRITE_FAIL',
      title: 'Cloudflare D1 initialization failed',
      detail: err.message,
      fetchImpl,
    });
    throw err;
  }

  const d1Stats = { rowsWritten: 0, rowsRead: 0 };
  const db = createTrackedD1(rawDb, d1Stats);

  const effIgnoreSchedule = ignoreSchedule !== undefined ? Boolean(ignoreSchedule) : source !== 'cron';
  const effInteractive = interactive !== undefined ? Boolean(interactive) : source === 'bot';
  const effMaxDurationMs = maxDurationMs > 0 ? maxDurationMs : effInteractive ? 20000 : 0;
  const runId = makeRunId(source);

  // Zero-Write Idle Tick Fast Path (v0.9.0): avoid poll_locks / poll_runs writes when nothing is due on cron
  if (!dryRun && !effIgnoreSchedule && backfill === 0) {
    const work = await hasPendingCronWork(db);
    if (work.idle) {
      return { skipped: 'idle', runId, results: [] };
    }
  }

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const logger = createLogger({ env, runId, db });
  const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
  const lastSendRef = { at: 0 };

  const [videoConfig, workerPublicUrl, globalIntervalSec, sendAsDocument, language, sensitiveMode, activeRecipients, defaultMediaTypes] =
    await Promise.all([
      getEffectiveVideoConfig(db, env),
      getEffectiveWorkerPublicUrl(db, env),
      getGlobalPollIntervalSec(db, env),
      getEffectiveSendAsDocument(db, env),
      getEffectiveLanguage(db, env),
      getEffectiveSensitiveMode(db, env, null),
      listRecipientChats(db, env, { includeDisabled: false }),
      getDefaultMediaTypes(db, env),
    ]);
  const runContext = {
    largeVideoUploads: 0,
    maxLargeVideoUploads: videoConfig.maxLargeUploadsPerRun,
    sendAsDocument,
    language,
    sensitiveMode,
    videoConfig,
    workerPublicUrl,
    globalIntervalSec,
    activeRecipients,
    defaultMediaTypes,
    d1Stats,
  };
  const lockTtl = videoConfig.mode === 'off' ? 90 : Math.max(90, 60 + videoConfig.maxLargeUploadsPerRun * 70);

  const locked = await acquirePollLock(db, 'poll', runId, source, lockTtl);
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
    const providerHealth = await areAllTimelineProvidersOpen(db, env);
    if (providerHealth.allOpen) {
      logger.log('WARN', 'circuit', `All timeline providers open until ${providerHealth.openUntil}`, {
        errorCode: ErrorCodes.CIRCUIT_OPEN,
      });
      return { skipped: 'circuit_open', runId, openUntil: providerHealth.openUntil, results: [] };
    }

    // Pre-fetch due accounts so queue budgets prevent starvation of Live Polling (no extra D1 query).
    const accounts = await getPollableAccounts(db, env, { ignoreSchedule: effIgnoreSchedule });
    const hasDueAccounts = accounts.length > 0;
    const retryMaxItems = hasDueAccounts ? 3 : 5;
    const retryBudgetCap = hasDueAccounts
      ? Math.max(4, Math.floor(budget.max * 0.3))
      : Math.max(4, Math.floor(budget.max * 0.5));
    const pendingMaxItems = hasDueAccounts ? 3 : 5;
    const pendingBudgetCap = hasDueAccounts
      ? Math.max(4, Math.floor(budget.max * 0.25))
      : Math.max(4, Math.floor(budget.max * 0.4));

    // 1) Process due retry_queue items first (capped to prevent starving pending & live polling)
    let retryOut = null;
    if (!dryRun) {
      retryOut = await processRetryQueue(db, env, {
        fetchImpl,
        budget,
        logger,
        sendDelayMs,
        lastSendRef,
        videoConfig,
        runContext,
        workerPublicUrl,
        maxItems: retryMaxItems,
        maxSubrequests: retryBudgetCap,
      });
      summary.delivered += retryOut.succeeded;
      summary.failed += retryOut.failed;
      if (retryOut.authError || retryOut.rateLimited) {
        return { skipped: null, runId, retryOut, results: [] };
      }
    }

    // 2) Process due pending_tweets hydrations (skipped during interactive /check for snappy UX)
    let pendingOut = null;
    if (!dryRun && !effInteractive && backfill === 0 && budget.canSpend(3)) {
      pendingOut = await processPendingHydrations(db, env, {
        fetchImpl,
        budget,
        logger,
        sendDelayMs,
        lastSendRef,
        videoConfig,
        runContext,
        workerPublicUrl,
        maxItems: pendingMaxItems,
        maxSubrequests: pendingBudgetCap,
        claimOwner: runId,
      });
      summary.delivered += pendingOut.delivered;
      summary.failed += pendingOut.failed;
      if (pendingOut.authError || pendingOut.rateLimited) {
        return { skipped: null, runId, retryOut, pendingOut, results: [] };
      }
    }

    // 3) Poll active due accounts in LRU Round-Robin order (#4)
    summary.accountsTotal = accounts.length;
    const results = [];

    for (let accIdx = 0; accIdx < accounts.length; accIdx++) {
      const acc = accounts[accIdx];
      const accKey = typeof acc === 'object' ? acc.accountKey : normUser(acc);
      const accName = typeof acc === 'object' ? acc.username : String(acc);
      if (effMaxDurationMs > 0 && results.length > 0 && Date.now() - startMs >= effMaxDurationMs) {
        summary.deferred++;
        results.push({ username: accName, accountKey: accKey, deferred: true, reason: 'TIME_BUDGET_EXCEEDED' });
        break;
      }
      if (!budget.canSpend(3)) {
        summary.deferred++;
        results.push({ username: accName, accountKey: accKey, deferred: true, reason: ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED });
        break;
      }
      if (accIdx > 0 && !effInteractive && sendDelayMs !== 0) {
        await new Promise((resolve) => setTimeout(resolve, 350 + Math.floor(Math.random() * 350)));
      }

      try {
        const r = await pollAccount(acc, db, env, {
          dryRun,
          backfill,
          fetchImpl,
          budget,
          logger,
          sendDelayMs,
          lastSendRef,
          videoConfig,
          runContext,
          workerPublicUrl,
          globalIntervalSec,
          interactive: effInteractive,
          source,
          runId,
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
        summary.failedAccounts.push(accKey);
        results.push({ username: accName, accountKey: accKey, error: safeMsg, errorCode });

        if (!err?.isBudgetExceeded && !dryRun) {
          await recordAccountDailyStat(db, accKey, { isError: true });
          await logger.recordError({
            component: 'fx',
            accountKey: accKey,
            errorCode,
            reason: safeMsg,
          });

          const blockedStatus =
            errorCode === ErrorCodes.FX_403_SUSPENDED
              ? 'suspended'
              : errorCode === ErrorCodes.FX_403_PROTECTED
                ? 'protected'
                : null;
          const failState = await recordAccountFailure(db, accKey, {
            errorCode,
            errorMessage: safeMsg,
            is404: errorCode === ErrorCodes.FX_404_NOT_FOUND,
            isPermanentBlock: Boolean(blockedStatus),
            blockedStatus,
          });

          if (failState.transitionedToBlocked) {
            const lang = await getEffectiveLanguage(db, env);
            const tzSpec = await getEffectiveTimezone(db, env, lang);
            const desc = describeError(err, {
              lang,
              tzSpec,
              nextPollAt: failState.nextPollAt,
              cronTickMinutes: getCronTickMinutes(env),
              rawMessage: safeMsg,
            });
            const nextRetryLocal = failState.nextPollAt
              ? formatLocalTime(failState.nextPollAt, tzSpec, { includeDate: true })
              : 'paused';
            await sendAdminAlert(db, env, {
              alertKey: `account_blocked:${accKey}:${failState.status}`,
              title: `Account @${accName} requires attention (${failState.status})`,
              detail: `${desc.title} [${errorCode}]\n${desc.cause}\nConsecutive errors: ${failState.consecutiveErrors} (404s: ${failState.consecutive404})\nNext retry: ${nextRetryLocal}`,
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

    // 3) Advance up to 1 due resumable backfill job if budget remains (fetch 5 to avoid starvation by backed-off jobs)
    const backfillResults = [];
    if (!dryRun && backfill === 0 && budget.canSpend(6)) {
      const jobs = await getActiveBackfillJobs(db, 5);
      for (const job of jobs) {
        if (!budget.canSpend(4)) break;
        const isDue = await isBackfillJobDue(db, job.job_id);
        if (!isDue) continue;
        const jobRecipients = await getRecipientsForAccount(db, env, job.account_key || job.username);
        const dynamicMaxPerBatch = computeDynamicBackfillBatch(budget.remaining(), jobRecipients.length);
        try {
          const bfRes = await processBackfillJob(job, db, env, {
            fetchImpl,
            budget,
            logger,
            sendDelayMs,
            maxPerBatch: dynamicMaxPerBatch,
            lastSendRef,
            videoConfig,
            runContext,
            workerPublicUrl,
            runId,
          });
          await clearBackfillRetryMeta(db, job.job_id);
          if (job.last_error && bfRes.status !== 'done') {
            await updateBackfillJobStatus(db, job.job_id, bfRes.status, { clearError: true }).catch(() => {});
          }
          backfillResults.push(bfRes);
          summary.delivered += bfRes.deliveredTweets || 0;
          if (bfRes.status === 'done' && source === 'cron' && env?.TELEGRAM_BOT_TOKEN) {
            const targetNotifyChat = bfRes.notifyChatId || firstAdminChatId(env);
            if (targetNotifyChat) {
              const lang = await getEffectiveLanguage(db, env);
              await callTelegram(
                env.TELEGRAM_BOT_TOKEN,
                'sendMessage',
                {
                  chat_id: targetNotifyChat,
                  text: formatBackfillCompletionNotice(bfRes, lang),
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                },
                fetchImpl,
                false,
                { maxAttempts: 2, timeoutMs: 10000 }
              ).catch((nErr) => {
                logger.log('WARN', 'backfill', `Completion notify failed: ${redactSecrets(nErr.message, env)}`);
              });
            }
          }
        } catch (err) {
          if (err?.isBudgetExceeded) break;
          const errorCode = err?.errorCode || 'BACKFILL_ERROR';
          const safeErrMsg = redactSecrets(err.message || String(err), env).slice(0, 300);
          await logger.recordError({
            component: 'backfill',
            accountKey: job.username,
            errorCode,
            reason: safeErrMsg,
          });
          const lang = await getEffectiveLanguage(db, env);
          const tzSpec = await getEffectiveTimezone(db, env, lang);
          const transient = isTransientErrorCode(errorCode);
          const targetNotifyChat = job.notify_chat_id || firstAdminChatId(env);

          if (!transient) {
            await updateBackfillJobStatus(db, job.job_id, 'paused', { lastError: safeErrMsg }).catch(() => {});
            await clearBackfillRetryMeta(db, job.job_id);
            if (source === 'cron' && env?.TELEGRAM_BOT_TOKEN && targetNotifyChat) {
              const desc = describeError(err, {
                lang,
                tzSpec,
                cronTickMinutes: getCronTickMinutes(env),
                rawMessage: safeErrMsg,
              });
              const notice = formatBackfillPausedNotice(job, desc, lang, { exhausted: false });
              await callTelegram(
                env.TELEGRAM_BOT_TOKEN,
                'sendMessage',
                {
                  chat_id: targetNotifyChat,
                  text: notice.text,
                  parse_mode: 'HTML',
                  disable_web_page_preview: true,
                  reply_markup: notice.replyMarkup,
                },
                fetchImpl,
                false,
                { maxAttempts: 2, timeoutMs: 10000 }
              ).catch(() => {});
            }
          } else {
            const backoff = await recordBackfillRetryBackoff(db, job.job_id);
            const desc = describeError(err, {
              lang,
              tzSpec,
              openUntil: err?.openUntil || null,
              nextPollAt: backoff.nextRetryAt,
              cronTickMinutes: getCronTickMinutes(env),
              rawMessage: safeErrMsg,
            });
            if (backoff.exhausted) {
              await updateBackfillJobStatus(db, job.job_id, 'paused', { lastError: safeErrMsg }).catch(() => {});
              await clearBackfillRetryMeta(db, job.job_id);
              if (source === 'cron' && env?.TELEGRAM_BOT_TOKEN && targetNotifyChat) {
                const notice = formatBackfillPausedNotice(job, desc, lang, { exhausted: true });
                await callTelegram(
                  env.TELEGRAM_BOT_TOKEN,
                  'sendMessage',
                  {
                    chat_id: targetNotifyChat,
                    text: notice.text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true,
                    reply_markup: notice.replyMarkup,
                  },
                  fetchImpl,
                  false,
                  { maxAttempts: 2, timeoutMs: 10000 }
                ).catch(() => {});
              }
            } else {
              await recordBackfillJobError(db, job.job_id, safeErrMsg).catch(() => {});
              if (backoff.count === 2) {
                const nextLocal = backoff.nextRetryAt
                  ? formatLocalTime(backoff.nextRetryAt, tzSpec, { includeDate: false })
                  : '-';
                await sendAdminAlert(db, env, {
                  alertKey: `backfill_stalled:${job.job_id}`,
                  title: `Backfill job stalled (@${job.username})`,
                  detail: `Job ${job.job_id} (${job.delivered_count}/${job.requested_count}) — ${desc.title} [${errorCode}]\n${desc.cause}\nNext auto-retry: ${nextLocal}`,
                  fetchImpl,
                });
              }
            }
          }
        }
        // Only process 1 due backfill job per cron tick
        break;
      }
    }

    if (!dryRun) {
      await runPeriodicMaintenance(db, { intervalMinutes: 120 });
    }

    return { skipped: null, runId, retryOut, pendingOut, results, backfillResults, subrequestsUsed: budget.used };
  } finally {
    summary.finishedAt = new Date().toISOString();
    summary.durationMs = Date.now() - startMs;
    summary.subrequestsUsed = budget.used;
    summary.d1RowsWritten = d1Stats.rowsWritten;
    summary.d1RowsRead = d1Stats.rowsRead;
    if (!dryRun) {
      try {
        await recordPollRun(db, summary);
        if (d1Stats.rowsWritten > 0) {
          await recordDailyD1Writes(rawDb, d1Stats.rowsWritten);
        }
      } catch (err) {
        logger.log('ERROR', 'storage', `Failed saving poll_run: ${err.message}`, {
          errorCode: ErrorCodes.DB_WRITE_FAIL,
        });
      }
    }
    logger.log('INFO', 'poll', 'Poll summary', {
      durationMs: summary.durationMs,
      subrequestsUsed: summary.subrequestsUsed,
      d1RowsWritten: summary.d1RowsWritten,
      d1RowsRead: summary.d1RowsRead,
      delivered: summary.delivered,
      failed: summary.failed,
    });
    await releasePollLock(db, 'poll', runId);
  }
}

async function fetchTwimgVideoManualRedirect(targetUrl, method, headers, fetchImpl) {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= 1; hop++) {
    const res = await fetchWithTimeout(
      currentUrl,
      { method, headers, redirect: 'manual' },
      { timeoutMs: 30000, fetchImpl }
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location') || '';
      await res.body?.cancel?.().catch(() => {});
      if (hop >= 1 || !loc) {
        return { errorStatus: 502 };
      }
      let nextUrl;
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { errorStatus: 502 };
      }
      if (!extractTwimgVideoPath(nextUrl)) {
        return { errorStatus: 502 };
      }
      currentUrl = nextUrl;
      continue;
    }
    return { response: res };
  }
  return { errorStatus: 502 };
}

export async function handleDownloadRequest(request, env, { fetchImpl = fetch, cacheImpl = undefined } = {}) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return Response.json({ ok: false, error: 'Method Not Allowed' }, { status: 405 });
  }
  const verified = await verifyDownloadRequest(request, env);
  if (!verified.ok) {
    return Response.json({ ok: false, error: verified.error }, { status: verified.status });
  }

  const reqHeaders = { 'User-Agent': 'Mozilla/5.0 (compatible; TwitterHarvestWorker/2.0)' };
  const rangeHeader = request.headers.get('Range');
  if (rangeHeader) reqHeaders.Range = rangeHeader;

  let upstream;
  try {
    const out = await fetchTwimgVideoManualRedirect(verified.targetUrl, request.method, reqHeaders, fetchImpl);
    if (!out.response) {
      return Response.json({ ok: false, error: 'Upstream video redirect blocked' }, { status: out.errorStatus || 502 });
    }
    upstream = out.response;
  } catch {
    return Response.json({ ok: false, error: 'Upstream video fetch failed' }, { status: 502 });
  }

  // Auto-refresh expired video.twimg.com URL via Pipeline B (zero-auth, dryRun, edge cached)
  if ((upstream.status === 403 || upstream.status === 404 || upstream.status === 410) && verified.tweetId && verified.username) {
    await upstream.body?.cancel?.().catch(() => {});
    const cache = cacheImpl !== undefined ? cacheImpl : globalThis.caches?.default || null;
    const cacheKey = new Request(
      `https://dl-cache.internal/refresh/${encodeURIComponent(verified.tweetId)}/${encodeURIComponent(verified.mediaId || 'default')}`
    );
    let cachedEntry = null;
    if (cache?.match) {
      try {
        const hit = await cache.match(cacheKey);
        if (hit) cachedEntry = await hit.json();
      } catch {
        cachedEntry = null;
      }
    }

    if (cachedEntry?.notFound) {
      return Response.json({ ok: false, error: 'Video no longer available upstream' }, { status: 410 });
    }

    let bestUrl = cachedEntry?.url && extractTwimgVideoPath(cachedEntry.url) ? cachedEntry.url : null;
    if (!bestUrl) {
      try {
        const db = env?.STATE_DB ? await initStorage(env) : null;
        const freshTweet = await fetchSingleTweetWithFallback(verified.username, verified.tweetId, db, env, {
          allowedTypes: new Set(['video', 'gif']),
          fetchImpl,
          dryRun: true,
        });
        const matched =
          freshTweet?.media?.find((m) => verified.mediaId && m.mediaId === verified.mediaId) ||
          freshTweet?.media?.find((m) => m.type === 'video' || m.type === 'gif');
        const candidateUrl = matched ? videoCandidates(matched)[0]?.url || matched.url : null;
        if (candidateUrl && extractTwimgVideoPath(candidateUrl)) {
          bestUrl = candidateUrl;
          if (cache?.put) {
            await cache
              .put(
                cacheKey,
                new Response(JSON.stringify({ url: bestUrl }), {
                  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600' },
                })
              )
              .catch(() => {});
          }
        } else {
          if (cache?.put) {
            await cache
              .put(
                cacheKey,
                new Response(JSON.stringify({ notFound: true }), {
                  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
                })
              )
              .catch(() => {});
          }
          return Response.json({ ok: false, error: 'Video no longer available upstream' }, { status: 410 });
        }
      } catch {
        // fall through to 502 below
      }
    }

    if (bestUrl) {
      try {
        const out2 = await fetchTwimgVideoManualRedirect(bestUrl, request.method, reqHeaders, fetchImpl);
        if (!out2.response) {
          return Response.json({ ok: false, error: 'Upstream video redirect blocked' }, { status: out2.errorStatus || 502 });
        }
        upstream = out2.response;
      } catch {
        return Response.json({ ok: false, error: 'Upstream video fetch failed' }, { status: 502 });
      }
    }
  }

  if (!upstream.ok && upstream.status !== 206) {
    await upstream.body?.cancel?.().catch(() => {});
    return Response.json({ ok: false, error: `Upstream video fetch failed (${upstream.status})` }, { status: 502 });
  }

  const resHeaders = new Headers({
    'Content-Type': 'video/mp4',
    'Content-Disposition': `attachment; filename="${verified.filename}"`,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
  });
  const cl = upstream.headers.get('content-length');
  if (cl) resHeaders.set('Content-Length', cl);
  const cr = upstream.headers.get('content-range');
  if (cr) resHeaders.set('Content-Range', cr);

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers: resHeaders,
  });
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runPoll(env, { source: 'cron' })
        .then((outcome) => {
          console.log('Cron poll completed:', redactSecrets(JSON.stringify(outcome), env));
        })
        .catch((err) => {
          console.error('Cron poll failed:', redactSecrets(err?.message || err, env));
        })
    );
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true });
    }

    if (url.pathname === '/dl') {
      return handleDownloadRequest(request, env);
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
          processBackfillJobFn: processBackfillJob,
        });
      } catch (err) {
        const safeErr = redactSecrets(err?.message || String(err), env);
        console.error('Webhook handling error:', safeErr);
        try {
          const db = await initStorage(env);
          const logger = createLogger({ env, runId: makeRunId('webhook'), db });
          await logger.recordError({
            component: 'bot',
            errorCode: err?.errorCode || 'WEBHOOK_ERROR',
            reason: safeErr.slice(0, 500),
          });
        } catch {
          // Best-effort logging only
        }
        const msg = verified.update?.message;
        if (msg?.chat?.id && isAuthorizedMessage(msg, env)) {
          try {
            await callTelegram(env.TELEGRAM_BOT_TOKEN, 'sendMessage', {
              chat_id: msg.chat.id,
              text: `❌ Command error: <code>${escapeHtml(safeErr.slice(0, 200))}</code>`,
              parse_mode: 'HTML',
            });
          } catch {
            // Best-effort admin reply only
          }
        }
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
      const [providers, globalIntervalSec, videoConfig, workerPublicUrl, pollAccounts, recipients, stats7d] =
        await Promise.all([
          getAllProviderStates(db, env),
          getGlobalPollIntervalSec(db, env),
          getEffectiveVideoConfig(db, env),
          getEffectiveWorkerPublicUrl(db, env),
          listMonitoredAccountsForPolling(db, env),
          getEffectiveRecipients(db, env),
          getPollRunStats(db, 168),
        ]);
      const cronTickMinutes = getCronTickMinutes(env);
      const adaptiveBounds = getAdaptiveBounds(env);
      const budget = calculateResourceBudget({
        accounts: pollAccounts,
        globalIntervalSec,
        cronTickMinutes,
        activeChats: recipients.length || 1,
        avgSubreqPerAccount: stats7d.avgSubreqPerAccount,
        adaptiveMinSec: adaptiveBounds.minSec,
        adaptiveMaxSec: adaptiveBounds.maxSec,
      });
      return Response.json({
        ok: true,
        storage: 'd1',
        targetAccounts: await getEffectiveAccounts(db, env),
        recipientChats: recipients,
        recipientDetails: await listRecipientChats(db, env, { includeDisabled: true }),
        maxRecipients: getMaxRecipients(env),
        sendAsDocument: await getEffectiveSendAsDocument(db, env),
        sensitiveMode: await getEffectiveSensitiveMode(db, env),
        includeQuoteMedia: parseBoolEnv(env.INCLUDE_QUOTE_MEDIA, false),
        includeAltText: parseBoolEnv(env.INCLUDE_ALT_TEXT, false),
        language: await getEffectiveLanguage(db, env),
        polling: { globalIntervalSec, cronTickMinutes, adaptiveBounds, budget },
        videoConfig,
        workerPublicUrlConfigured: Boolean(workerPublicUrl),
        accounts: await listAccountsMap(db),
        trackedMediaCount: await getTrackedMediaCount(db),
        circuitBreaker: await getCircuitState(db, 'fx'),
        providers,
        pendingHydrationCount: await getPendingTweetsCount(db),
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

    if (url.pathname === '/probe') {
      const user = String(url.searchParams.get('user') || '').trim().replace(/^@+/, '');
      if (!/^[A-Za-z0-9_]{1,15}$/.test(user)) {
        return Response.json({ ok: false, error: 'Invalid username parameter' }, { status: 400 });
      }
      const baseUrls = [...getFxBaseUrls(env), ...getFxMirrorUrls(env)];
      const t0 = Date.now();
      const lookup = await lookupProfileDetailed(user, {
        baseUrls,
        maxAttempts: 2,
        timeoutMs: 7000,
        baseDelayMs: 300,
      });
      return Response.json({ ok: true, username: user, durationMs: Date.now() - t0, lookup });
    }

    if (url.pathname === '/export') {
      const db = await initStorage(env);
      const table = url.searchParams.get('table');
      if (table) {
        try {
          const page = await exportBackupTablePage(db, {
            table,
            limit: url.searchParams.get('limit'),
            cursor: url.searchParams.get('cursor'),
          });
          return new Response(JSON.stringify(page), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        } catch (err) {
          return Response.json({ ok: false, error: err.message }, { status: 400 });
        }
      }
      const full = url.searchParams.get('full') === '1';
      const backup = await exportBackup(db, env, { full });
      return new Response(JSON.stringify(backup), {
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
      const declaredLen = Number(request.headers.get('Content-Length') || 0);
      if (declaredLen > MAX_RESTORE_BODY_BYTES) {
        return Response.json({ ok: false, error: 'Backup payload exceeds 10 MB limit' }, { status: 413 });
      }
      let rawText;
      try {
        rawText = await request.text();
      } catch {
        return Response.json({ ok: false, error: 'Unable to read request body' }, { status: 400 });
      }
      if (new TextEncoder().encode(rawText).byteLength > MAX_RESTORE_BODY_BYTES) {
        return Response.json({ ok: false, error: 'Backup payload exceeds 10 MB limit' }, { status: 413 });
      }
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
      }
      const dryRun = url.searchParams.get('dry_run') === '1';
      const db = await initStorage(env);
      if (dryRun) {
        try {
          const result = await restoreBackup(db, payload, { dryRun: true });
          return Response.json(result);
        } catch (err) {
          return Response.json({ ok: false, error: redactSecrets(err.message, env) }, { status: 400 });
        }
      }
      const runId = makeRunId('restore');
      const locked = await acquirePollLock(db, 'poll', runId, 'restore', 90);
      if (!locked) {
        return Response.json(
          { ok: false, error: 'Another poll or restore operation is currently running' },
          { status: 409 }
        );
      }
      try {
        const result = await restoreBackup(db, payload, { dryRun: false });
        return Response.json(result);
      } catch (err) {
        return Response.json({ ok: false, error: redactSecrets(err.message, env) }, { status: 400 });
      } finally {
        await releasePollLock(db, 'poll', runId);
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
        'GET /dl (Signed HMAC MP4 download proxy)',
        'GET /status (Header: X-Trigger-Key)',
        'GET /logs?type=errors|runs&account=&code=&limit=20 (Header: X-Trigger-Key)',
        'GET /probe?user=<handle> (Header: X-Trigger-Key)',
        'GET /export (Header: X-Trigger-Key)',
        'POST /run?backfill=0&dry_run=0 (Header: X-Trigger-Key)',
        'POST /restore?dry_run=1 (Header: X-Trigger-Key)',
        'POST /setup-webhook (Header: X-Trigger-Key)',
        'POST /webhook (Header: X-Telegram-Bot-Api-Secret-Token)',
      ],
    });
  },
};
