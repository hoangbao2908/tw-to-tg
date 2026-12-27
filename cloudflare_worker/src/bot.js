import { describeError, isTransientErrorCode } from './error_ux.js';
import { getFxBaseUrls, getFxMirrorUrls, lookupProfileDetailed } from './fx.js';
import { createLogger } from './logger.js';
import {
  CONTENT_TYPE_BITS,
  DEFAULT_CONTENT_TYPES,
  VALID_CONTENT_TYPES,
  contentTypesToMask,
  maskToContentTypes,
  parseContentTypes,
} from './providers/contract.js';
import {
  fetchSingleTweetWithFallback,
  formatCircuitWait,
  getAllProviderStates,
  resetProviderCircuits,
  runProviderShadowDiff,
} from './providers/index.js';
import { ErrorCodes, SubrequestBudget } from './retry.js';
import {
  calculateResourceBudget,
  formatInterval,
  getAdaptiveBounds,
  getAdaptiveTierInfo,
  getCronTickMinutes,
  parseIntervalSeconds,
} from './scheduler.js';
import { deriveWebhookSecret, redactSecrets } from './security.js';
import {
  acquirePollLock,
  addRecipientChat,
  addTargetAccount,
  applyGlobalPollInterval,
  cancelActiveBackfillJobsForAccount,
  clearBackfillRetryMeta,
  createOrUpdateBackfillJob,
  exportBackup,
  formatRecipientTarget,
  getAccountDailyStats,
  getAccountDailyStatsSummary,
  getAccountRow,
  getBackfillJobById,
  getDefaultMediaTypes,
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  getEffectiveSensitiveMode,
  getEffectiveTimezone,
  getEffectiveVideoConfig,
  getEffectiveWorkerPublicUrl,
  getGlobalPollIntervalSec,
  getLatestResumableBackfillJob,
  getPendingTweetsCount,
  getPollRunStats,
  getRecipientChat,
  getRecipientCountsByAccount,
  getRecipientsForAccount,
  initStorage,
  listAccountSensitiveOverrides,
  listAccountsMap,
  listBackfillJobs,
  listDeadLetter,
  listFailedMonitoredAccounts,
  listMonitoredAccountsForPolling,
  listMonitoredAccountsWithMeta,
  listRecipientChats,
  normUser,
  normalizeLanguage,
  normalizeSensitiveMode,
  normalizeVideoUploadMode,
  parseRecipientTarget,
  queryLogs,
  recordAccountDailyStat,
  recordAccountFailure,
  recordPollRun,
  releasePollLock,
  removeRecipientChat,
  removeTargetAccount,
  requeueDeadLetter,
  resolveAccountRow,
  setAccountPollMode,
  setAccountSensitiveMode,
  setAccountStatus,
  setAllNonFixedPollMode,
  setChatAllowedAccounts,
  setChatAllowedMediaTypes,
  setDefaultMediaTypes,
  setGlobalSensitiveMode,
  setLanguage,
  setSendAsDocument,
  setTimezone,
  setVideoMaxUploadMb,
  setVideoUploadMode,
  setWorkerPublicUrl,
  toggleChatAllowedAccount,
  updateAccountFilters,
  updateBackfillJobStatus,
  updateRecipientChatMeta,
} from './storage.js';
import { callTelegram, deliverTweet } from './telegram.js';
import { safeCallbackData } from './utils/callback.js';
import { escapeHtml } from './utils/html.js';
import {
  TIMEZONE_PRESETS,
  computeNextCronTickMs,
  formatLocalTime,
  formatWaitAndLocalTime,
  parseTimezoneSpec,
} from './time.js';

export { deriveWebhookSecret };

const DEFAULT_MAX_RECIPIENTS = 10;
const ROUTE_PAGE_SIZE = 8; // 2 columns x 4 rows

function getMaxRecipients(env) {
  const n = Number(env?.MAX_RECIPIENTS);
  return Number.isFinite(n) && n >= 1 ? Math.min(25, Math.floor(n)) : DEFAULT_MAX_RECIPIENTS;
}

const X_STATUS_URL_RE =
  /https?:\/\/(?:www\.|mobile\.)?(?:x|twitter|fxtwitter|fixupx|vxtwitter)\.com\/([A-Za-z0-9_]{1,15}|i)\/status\/(\d{1,25})/i;

function extractXStatusLink(text) {
  const m = X_STATUS_URL_RE.exec(String(text || ''));
  if (!m) return null;
  return { username: m[1] === 'i' ? 'i' : m[1], tweetId: m[2], url: m[0] };
}

const BOT_COMMANDS = [
  { command: 'list', description: 'List monitored X accounts & status' },
  { command: 'route', description: 'Select X accounts per chat (inline menu)' },
  { command: 'chatmedia', description: 'Configure media types per chat/topic or global default' },
  { command: 'add', description: 'Add X account(s): /add user1 [--force]' },
  { command: 'remove', description: 'Remove X account(s): /remove user1' },
  { command: 'pause', description: 'Pause monitoring an account: /pause user' },
  { command: 'resume', description: 'Resume monitoring an account: /resume user' },
  { command: 'account', description: 'Show account details: /account user' },
  { command: 'listchat', description: 'List recipient chats/topics' },
  { command: 'addchat', description: 'Add chat or topic: /addchat <id> [thread_id] [name]' },
  { command: 'removechat', description: 'Remove recipient chat/topic: /removechat <id>' },
  { command: 'check', description: 'Check for new media now: /check [user]' },
  { command: 'backfill', description: 'Backfill: /backfill user [1-50] [force] | status | cancel' },
  { command: 'grab', description: 'Archive a single X post URL on demand' },
  { command: 'poll', description: 'Polling schedule & analytics: /poll [set|all|stats|budget]' },
  { command: 'video', description: 'Video upload mode (<=45 MB): /video [mode|max]' },
  { command: 'sensitive', description: 'NSFW mode: /sensitive [@user] [off|on|skip|inherit]' },
  { command: 'filter', description: 'Per-account filters: /filter @user [opts]' },
  { command: 'providers', description: 'Show zero-auth fallback provider health' },
  { command: 'dlq', description: 'List tweets in Dead-Letter Queue' },
  { command: 'retry', description: 'Retry DLQ tweet: /retry <tweet_id|all>' },
  { command: 'logs', description: 'View logs: /logs [errors|runs] [user] [limit]' },
  { command: 'doc', description: 'Toggle uncompressed photos: /doc on|off' },
  { command: 'language', description: 'Set bot & caption language: /language en|vi' },
  { command: 'tz', description: 'Set display timezone: /tz [Asia/Ho_Chi_Minh|+7]' },
  { command: 'backup', description: 'Export D1 backup JSON to this chat' },
  { command: 'id', description: 'Show your Telegram User ID & Chat ID' },
  { command: 'help', description: 'Show command guide' },
];

const STATUS_ICON = {
  active: '🟢',
  paused: '⏸',
  error: '⚠️',
  protected: '🔒',
  suspended: '🚫',
};

const BOT_STRINGS = {
  en: {
    helpTitle: '<b>🤖 tw-to-tg Bot Commands</b>',
    helpLines: [
      '/list — List monitored X accounts &amp; status',
      '/add <code>@user1 [user2] [--force]</code> — Add account(s) to monitor',
      '/remove <code>@user1 [user2]</code> — Stop monitoring account(s)',
      '/pause <code>@user</code> — Pause polling an account',
      '/resume <code>@user</code> — Resume polling an account',
      '/account <code>@user</code> — Inspect account details',
      '/listchat — List recipient chats &amp; channels',
      '/route — Select which X accounts each chat receives (inline menu)',
      '/chatmedia <code>[default|&lt;chat_id[_topic_id]&gt; csv|inherit]</code> — Configure media types per chat/topic',
      '/addchat <code>&lt;chat_id&gt;</code> — Add a recipient chat or channel (max {MAX})',
      '/removechat <code>&lt;chat_id&gt;</code> — Remove a recipient chat or channel',
      '/check <code>[user]</code> — Poll for new media right now',
      '/backfill <code>@user [1-50] [force]</code> — Resumable backfill (also <code>status</code>, <code>resume</code>, <code>cancel</code>)',
      '/grab <code>&lt;x_url&gt;</code> — Archive a single X post URL on demand',
      '/poll <code>[set &lt;iv&gt;|@user fixed &lt;iv&gt;|adaptive|global|all adaptive|global|budget|stats [7d|30d|@user]]</code> — Polling &amp; analytics',
      '/video <code>[mode best|eco|off|max 20-45]</code> — Streaming video upload settings',
      '/sensitive <code>[@user] [off|on|skip|inherit]</code> — NSFW spoiler/skip mode (default: off)',
      '/filter <code>@user [media|reposts|replies|quotes|allow|block|reset]</code> — Per-account filters',
      '/providers <code>[reset [name|all]|shadow @user]</code> — Show provider health/metrics, reset CBs &amp; shadow diff',
      '/dlq — View Dead-Letter Queue',
      '/retry <code>&lt;tweet_id|all&gt;</code> — Requeue failed tweet(s) from DLQ',
      '/logs <code>[errors|runs] [@user] [limit]</code> — Query recent logs',
      '/doc <code>[on|off]</code> — Toggle sending original uncompressed photos',
      '/language <code>[en|vi]</code> — Set bot &amp; caption language (default: en)',
      '/tz <code>[zone|+7]</code> — Set display timezone (e.g. <code>Asia/Ho_Chi_Minh</code>, <code>+7</code>, <code>UTC</code>)',
      '/backup — Export JSON backup of D1 state',
      '/id — Show your Telegram User ID &amp; Chat ID',
      '/help — Show this help message',
    ],
    adminNotConfigured:
      '🔒 Admin access is disabled because <code>ADMIN_USER_ID</code> is not set. Send <code>/id</code> to get your User ID and configure <code>npx wrangler secret put ADMIN_USER_ID</code>.',
    listHeader: (count) => `<b>📋 Monitored Accounts (${count})</b>`,
    docLine: (on) => `📎 Send original doc: <b>${on ? 'ON' : 'OFF'}</b>`,
    langLabel: (lang) => `🌐 Language: <b>${lang}</b>`,
    recipientsLabel: (count, max, list) => `📬 Recipients (${count}/${max}): ${list}`,
    none: '(none)',
    empty: '(empty)',
    noAccounts: 'No accounts configured. Use <code>/add username</code> to start.',
    pendingBaseline: '<i>pending first run (baseline)</i>',
    sentLabel: (n) => `sent: ${n}`,
    lastLabel: (id) => `last: ${id}`,
    errLabel: (e) => `err: ${e}`,
    idReply: (uid, cid) => `👤 User ID: <code>${uid}</code>\n💬 Chat ID: <code>${cid}</code>`,
    forwardedChatReply: (title, cid, type) =>
      `📢 Forwarded ${type}: <b>${title}</b>\n🆔 Chat ID: <code>${cid}</code>\n\nUse <code>/addchat ${cid}</code> to send media here.`,
    listchatHeader: (count, max) => `<b>📬 Recipient Chats (${count}/${max})</b>`,
    listchatEmpty: 'No recipient chats configured. Use <code>/addchat &lt;chat_id&gt;</code>.',
    listchatTip:
      '<i>Tip: forward any post from a Channel here to see its Chat ID, then run</i> <code>/addchat &lt;id&gt;</code>.',
    addUsage: 'Usage: <code>/add username1 [username2] [--force]</code>',
    invalidUser: (u) => `❌ <code>${u}</code>: invalid X username.`,
    addedVerified: (u) => `✅ Added <b>@${u}</b> (first run records baseline).`,
    addedUnverified: (u, note) =>
      `⚠️ Added <b>@${u}</b> (forced/unverified — ${note}, will retry on next poll).`,
    rejectedMissing: (u, reason) =>
      `❌ Rejected <b>@${u}</b>: ${reason}. Use <code>/add @${u} --force</code> to override.`,
    duplicateId: (u, existing) =>
      `ℹ️ <b>@${u}</b> matches existing tracked account <b>@${existing}</b> (same X User ID).`,
    alreadyInList: (u) => `ℹ️ <b>@${u}</b> is already in the list.`,
    currentList: (list) => `📋 Current list: ${list}`,
    removeUsage: 'Usage: <code>/remove username1 [username2]</code>',
    removedUser: (u) => `🗑 Removed <b>@${u}</b>.`,
    notInList: (u) => `ℹ️ <b>@${u}</b> was not in the list.`,
    pausedOk: (u) => `⏸ Paused <b>@${u}</b>.`,
    resumedOk: (u) => `🟢 Resumed <b>@${u}</b>.`,
    accountNotFound: (u) => `ℹ️ <b>@${u}</b> not found.`,
    pauseUsage: 'Usage: <code>/pause @username</code>',
    resumeUsage: 'Usage: <code>/resume @username</code>',
    accountUsage: 'Usage: <code>/account @username</code>',
    docOn: '📎 Send original uncompressed photos: <b>ON</b>',
    docOff: '📎 Send original uncompressed photos: <b>OFF</b>',
    docStatus: (on) =>
      `📎 Send original uncompressed photos is currently <b>${on ? 'ON' : 'OFF'}</b>.\nUsage: <code>/doc on</code> or <code>/doc off</code>`,
    langStatus: (lang) =>
      `🌐 Bot &amp; caption language is currently <b>${lang}</b>.\nUsage: <code>/language en</code> or <code>/language vi</code>`,
    langUnsupported: 'Unsupported language. Usage: <code>/language en</code> or <code>/language vi</code>',
    langSetEn: '🌐 Bot &amp; caption language set to <b>English (EN)</b>.',
    langSetVi: '🌐 Đã chuyển ngôn ngữ bot &amp; caption sang <b>Tiếng Việt (VI)</b>.',
    addchatUsage:
      'Usage: <code>/addchat &lt;chat_id&gt;</code>\n<i>Ask the user to send /id to the bot (or forward a channel post to @userinfobot) to get the Chat ID.</i>',
    chatVerifyFailed: (id, err) =>
      `❌ Cannot access chat <code>${id}</code>: ${err}\n<i>Make sure the bot is an Admin (for channels/groups) or the user sent /start first.</i>`,
    addedChat: (id, count, max, list) =>
      `✅ Added recipient <code>${id}</code>.\n📬 Recipients (${count}/${max}): ${list}\n\n<i>Note: for channels/groups, make sure the bot is an Admin; for users, they must press /start on the bot first.</i>`,
    chatExists: (id) => `ℹ️ <code>${id}</code> is already a recipient.`,
    chatLimit: (max) =>
      `⚠️ Limit reached (${max} recipients max). Remove one first with <code>/removechat &lt;id&gt;</code>.`,
    invalidChatId: (id) => `❌ Invalid Chat ID: <code>${id}</code>`,
    removechatUsage: 'Usage: <code>/removechat &lt;chat_id&gt;</code>',
    removedChat: (id, count, max, list) =>
      `🗑 Removed recipient <code>${id}</code>.\n📬 Recipients (${count}/${max}): ${list}`,
    chatNotFound: (id) => `ℹ️ <code>${id}</code> was not in recipients.`,
    checkingOne: (u) => `⏳ Checking <b>@${u}</b>...`,
    checkingAll: '⏳ Checking all accounts...',
    checkAlreadyRunning: '⏳ Another poll is currently running. Please try again in a moment.',
    checkDoneTitle: '<b>✅ Check done</b>',
    checkBaseline: (u, n) => `• @${u}: baseline recorded (${n} tweets)`,
    checkSent: (u, sent, fetched) => `• @${u}: sent ${sent} tweet(s) (fetched ${fetched})`,
    checkFailed: (err) => `❌ Check failed: ${err}`,
    backfillUsage:
      'Usage:\n• <code>/backfill @user [1-50] [force]</code>\n• <code>/backfill status</code>\n• <code>/backfill resume @user</code>\n• <code>/backfill cancel @user</code>',
    backfilling: (u, n) => `⏳ Backfilling last ${n} media post(s) for <b>@${u}</b>...`,
    backfillQueued: (u, n, sent) =>
      `<b>⏳ Backfill job active</b>\n• @${u}: delivered ${sent}/${n} tweet(s). Remaining posts will continue automatically on cron.`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Backfill done</b>\n• @${u}: sent ${sent} tweet(s) (fetched ${fetched})`,
    backfillFailed: (err) => `❌ Backfill failed: ${err}`,
    backfillEmpty: 'No backfill jobs found.',
    dlqEmpty: '✅ Dead-Letter Queue is empty.',
    dlqHeader: (n) => `<b>☠️ Dead-Letter Queue (${n})</b>`,
    dlqHint: '<i>Use /retry &lt;tweet_id|all&gt; to requeue.</i>',
    checkNotMonitored: (u) => `ℹ️ <b>@${u}</b> is not monitored yet. Use <code>/add @${u}</code> first.`,
    sensitiveHeader: (mode) => `🔞 Sensitive media mode: <b>${mode.toUpperCase()}</b>`,
    sensitiveHelp: '<i>Usage: /sensitive off | on | skip  ·  /sensitive @user off | on | skip | inherit</i>',
    sensitiveSetGlobal: (mode) => `🔞 Global sensitive media mode set to <b>${mode.toUpperCase()}</b>.`,
    sensitiveSetAccount: (u, mode) =>
      mode ? `🔞 Sensitive mode for <b>@${u}</b> set to <b>${mode.toUpperCase()}</b>.` : `🔞 Sensitive mode for <b>@${u}</b> reset to <b>INHERIT</b>.`,
    sensitiveInvalid: 'Invalid mode. Use <code>off</code>, <code>on</code> (spoiler), <code>skip</code>, or <code>inherit</code>.',
    providersHeader: '<b>🔌 Zero-Auth Providers Health</b>',
    grabUsage: 'Usage: <code>/grab &lt;x_status_url&gt;</code> (or paste an X post link in this chat).',
    grabbing: '⏳ Fetching post via zero-auth pipeline...',
    grabNotFound: '❌ Could not fetch media for this X post across all enabled providers.',
    grabForwarded: (label) => `✅ Sent to <b>${label}</b>.`,
    filterUsage: 'Usage:\n• <code>/filter @user</code>\n• <code>/filter @user media photo,video,gif,voice,text</code>\n• <code>/filter @user reposts on|off|default</code>\n• <code>/filter @user replies on|off|default</code>\n• <code>/filter @user quotes on|off|default</code>\n• <code>/filter @user allow kw1,kw2|clear</code>\n• <code>/filter @user block kw1,kw2|clear</code>\n• <code>/filter @user reset</code>',
    filterUpdated: (u) => `✅ Updated filters for <b>@${u}</b>.`,
    accMonitored: (v) => `• Monitored: <b>${v ? 'yes' : 'no'}</b>`,
    accXId: (id) => `• X User ID: <code>${id}</code>`,
    accAliases: (v) => `• Aliases: ${v}`,
    accSent: (n) => `• Sent count: <b>${n}</b>`,
    accLastTweet: (id) => `• Last tweet ID: <code>${id}</code>`,
    accErrors: (e, e404) => `• Errors: ${e} (404s: ${e404})`,
    accSensitive: (m) => `• Sensitive: <b>${m}</b>`,
    retryUsage: 'Usage: <code>/retry &lt;tweet_id|all&gt;</code>',
    retryDone: (n) => `🔁 Requeued <b>${n}</b> tweet(s) from DLQ into retry queue.`,
    logsEmpty: 'No log entries matching this filter.',
    backupCaption: (accounts, media) =>
      `💾 tw-to-tg D1 backup (v2) — ${accounts} account(s), ${media} tracked media row(s).`,
    backupFailed: (err) => `❌ Backup failed: ${err}`,
    routeHeader: (count, max) => `<b>📬 Account Routing per Chat (${count}/${max})</b>`,
    routeSub: 'Tap a chat to choose which X accounts it receives:',
    routeEmpty: 'No recipient chats configured. Forward a post from a channel here or use <code>/addchat &lt;chat_id&gt;</code>.',
    routeTip: '<i>Tip: forward any post from a Channel here to add it with one tap.</i>',
    routeModeAll: '🌐 All',
    routeModeAllFull: '🌐 All accounts (auto-includes newly added)',
    routeModeCustom: (selected, total) => `🎯 ${selected}/${total}`,
    routeModeCustomFull: (selected, total) => `🎯 Custom (${selected}/${total} accounts)`,
    routeModeMuted: (total) => `🔇 Muted (0/${total})`,
    routeModeMutedFull: (total) => `🔇 Muted (0/${total} accounts)`,
    routeDisabledBadge: 'disabled',
    routeDisabledNote: '⛔ <i>This chat is currently disabled (e.g., bot was kicked or blocked). Re-enable after restoring bot access.</i>',
    routeCfgHeader: (label) => `⚙️ <b>${label}</b>`,
    routeCfgChatId: (id) => `🆔 Chat ID: <code>${id}</code>`,
    routeCfgMode: (mode) => `📌 Mode: ${mode}`,
    routeCfgHint: '<i>Changes save automatically on every tap.</i>',
    routeNoAccounts: 'No monitored X accounts yet. Use <code>/add @username</code> first.',
    btnRefreshNames: '🔄 Refresh names',
    btnClose: '✖️ Close',
    btnDone: '✖️ Done',
    btnBackToChats: '⬅️ Chats',
    btnPrev: '⬅️ Prev',
    btnNext: 'Next ➡️',
    btnAll: '🌐 All',
    btnClearAll: '☐ Clear all',
    btnReenable: '🔁 Re-enable chat',
    btnAddThisChat: '➕ Add this chat',
    btnConfigureChannel: '⚙️ Select accounts',
    btnOpenRouting: '⚙️ Open Routing',
    btnForceAdd: (u) => `⚠️ Force add @${u}`,
    toastForceAdded: (u) => `✅ Force-added @${u}`,
    toastRefreshed: 'Channel names refreshed',
    toastClosed: 'Menu closed',
    toastChatNotFound: 'Chat no longer exists',
    toastAccountNotFound: 'Account no longer monitored',
    toastToggledOn: (u) => `✅ Enabled @${u}`,
    toastToggledOff: (u) => `☐ Disabled @${u}`,
    toastAllSet: '🌐 Set to receive all accounts',
    toastCleared: '🔇 Cleared all accounts (muted)',
    toastReenabled: '✅ Chat re-enabled',
    toastReenableFailed: (err) => `❌ Cannot access chat: ${err}`,
    toastChatAdded: '✅ Chat added',
    toastChatExists: 'Already in recipients',
    toastChatLimit: (max) => `Limit reached (${max} max)`,
    backfillNoRecipients: (u) =>
      `⚠️ <b>@${u}</b> currently has <b>0 active recipient chats</b> subscribed.\nSelect a chat in <code>/route</code> first, then run <code>/backfill</code> again.`,
    routingLabel: (list) => `• Routing: ${list}`,
  },
  vi: {
    helpTitle: '<b>🤖 Danh sách lệnh Bot tw-to-tg</b>',
    helpLines: [
      '/list — Xem danh sách tài khoản X &amp; trạng thái',
      '/add <code>@user1 [user2] [--force]</code> — Thêm tài khoản cần theo dõi',
      '/remove <code>@user1 [user2]</code> — Ngừng theo dõi tài khoản',
      '/pause <code>@user</code> — Tạm dừng quét tài khoản',
      '/resume <code>@user</code> — Tiếp tục quét tài khoản',
      '/account <code>@user</code> — Xem chi tiết tài khoản',
      '/listchat — Xem danh sách chat/channel nhận ảnh',
      '/route — Chọn tài khoản X cho từng kênh bằng nút bấm',
      '/chatmedia <code>[default|&lt;chat_id[_topic_id]&gt; csv|inherit]</code> — Chọn loại media cho từng kênh/topic',
      '/addchat <code>&lt;chat_id&gt;</code> — Thêm chat/channel nhận ảnh (tối đa {MAX})',
      '/removechat <code>&lt;chat_id&gt;</code> — Xóa chat/channel nhận ảnh',
      '/check <code>[user]</code> — Quét bài mới ngay lập tức',
      '/backfill <code>@user [1-50] [force]</code> — Kéo bù có resume (<code>status</code>, <code>resume</code>, <code>cancel</code>)',
      '/grab <code>&lt;x_url&gt;</code> — Lưu lẻ 1 bài X bất kỳ (hoặc dán thẳng link)',
      '/poll <code>[set &lt;iv&gt;|@user fixed &lt;iv&gt;|adaptive|global|all adaptive|global|budget|stats [7d|30d|@user]]</code> — Lịch quét &amp; thống kê',
      '/video <code>[mode best|eco|off|max 20-45]</code> — Cấu hình upload video streaming',
      '/sensitive <code>[@user] [off|on|skip|inherit]</code> — Làm mờ/bỏ qua bài nhạy cảm (mặc định: off)',
      '/filter <code>@user [media|reposts|replies|quotes|allow|block|reset]</code> — Bộ lọc riêng theo tài khoản',
      '/providers <code>[reset [name|all]|shadow @user]</code> — Xem sức khỏe/metrics, reset CB &amp; so sánh shadow',
      '/dlq — Xem danh sách bài lỗi trong DLQ',
      '/retry <code>&lt;tweet_id|all&gt;</code> — Thử gửi lại bài từ DLQ',
      '/logs <code>[errors|runs] [@user] [limit]</code> — Truy vấn lịch sử log &amp; lỗi',
      '/doc <code>[on|off]</code> — Bật/tắt gửi kèm file ảnh gốc không nén',
      '/language <code>[en|vi]</code> — Đổi ngôn ngữ bot &amp; caption (mặc định: en)',
      '/tz <code>[zone|+7]</code> — Đặt múi giờ hiển thị (vd: <code>Asia/Ho_Chi_Minh</code>, <code>+7</code>, <code>UTC</code>)',
      '/backup — Xuất file JSON sao lưu dữ liệu D1',
      '/id — Xem Telegram User ID &amp; Chat ID của bạn',
      '/help — Xem hướng dẫn lệnh này',
    ],
    adminNotConfigured:
      '🔒 Quyền quản trị đang bị khóa vì chưa cấu hình <code>ADMIN_USER_ID</code>. Hãy gửi <code>/id</code> để lấy User ID rồi chạy <code>npx wrangler secret put ADMIN_USER_ID</code>.',
    listHeader: (count) => `<b>📋 Tài khoản đang theo dõi (${count})</b>`,
    docLine: (on) => `📎 Gửi file gốc: <b>${on ? 'BẬT' : 'TẮT'}</b>`,
    langLabel: (lang) => `🌐 Ngôn ngữ: <b>${lang}</b>`,
    recipientsLabel: (count, max, list) => `📬 Nơi nhận (${count}/${max}): ${list}`,
    none: '(trống)',
    empty: '(trống)',
    noAccounts: 'Chưa có tài khoản nào. Dùng <code>/add username</code> để thêm.',
    pendingBaseline: '<i>đang chờ lượt quét đầu tiên (baseline)</i>',
    sentLabel: (n) => `đã gửi: ${n}`,
    lastLabel: (id) => `mới nhất: ${id}`,
    errLabel: (e) => `lỗi: ${e}`,
    idReply: (uid, cid) => `👤 User ID: <code>${uid}</code>\n💬 Chat ID: <code>${cid}</code>`,
    forwardedChatReply: (title, cid, type) =>
      `📢 Tin nhắn chuyển tiếp từ ${type}: <b>${title}</b>\n🆔 Chat ID: <code>${cid}</code>\n\nDùng lệnh <code>/addchat ${cid}</code> để thêm nơi nhận này.`,
    listchatHeader: (count, max) => `<b>📬 Danh sách nơi nhận (${count}/${max})</b>`,
    listchatEmpty: 'Chưa có nơi nhận nào. Dùng <code>/addchat &lt;chat_id&gt;</code> để thêm.',
    listchatTip:
      '<i>Mẹo: chuyển tiếp (forward) 1 bài bất kỳ từ Channel vào đây để lấy Chat ID, rồi gõ</i> <code>/addchat &lt;id&gt;</code>.',
    addUsage: 'Cách dùng: <code>/add username1 [username2] [--force]</code>',
    invalidUser: (u) => `❌ <code>${u}</code>: tên tài khoản X không hợp lệ.`,
    addedVerified: (u) => `✅ Đã thêm <b>@${u}</b> (lượt đầu sẽ ghi nhận mốc baseline).`,
    addedUnverified: (u, note) =>
      `⚠️ Đã thêm <b>@${u}</b> (bắt buộc/chưa xác thực — ${note}, sẽ thử lại ở lượt quét tới).`,
    rejectedMissing: (u, reason) =>
      `❌ Từ chối thêm <b>@${u}</b>: ${reason}. Dùng <code>/add @${u} --force</code> nếu vẫn muốn thêm.`,
    duplicateId: (u, existing) =>
      `ℹ️ <b>@${u}</b> trùng X User ID với tài khoản đang theo dõi <b>@${existing}</b>.`,
    alreadyInList: (u) => `ℹ️ <b>@${u}</b> đã có trong danh sách rồi.`,
    currentList: (list) => `📋 Danh sách hiện tại: ${list}`,
    removeUsage: 'Cách dùng: <code>/remove username1 [username2]</code>',
    removedUser: (u) => `🗑 Đã xóa <b>@${u}</b>.`,
    notInList: (u) => `ℹ️ <b>@${u}</b> không có trong danh sách.`,
    pausedOk: (u) => `⏸ Đã tạm dừng <b>@${u}</b>.`,
    resumedOk: (u) => `🟢 Đã tiếp tục theo dõi <b>@${u}</b>.`,
    accountNotFound: (u) => `ℹ️ Không tìm thấy <b>@${u}</b>.`,
    pauseUsage: 'Cách dùng: <code>/pause @username</code>',
    resumeUsage: 'Cách dùng: <code>/resume @username</code>',
    accountUsage: 'Cách dùng: <code>/account @username</code>',
    docOn: '📎 Gửi kèm ảnh gốc không nén: <b>BẬT</b>',
    docOff: '📎 Gửi kèm ảnh gốc không nén: <b>TẮT</b>',
    docStatus: (on) =>
      `📎 Gửi kèm ảnh gốc không nén hiện đang <b>${on ? 'BẬT' : 'TẮT'}</b>.\nCách dùng: <code>/doc on</code> hoặc <code>/doc off</code>`,
    langStatus: (lang) =>
      `🌐 Ngôn ngữ bot &amp; caption hiện tại: <b>${lang}</b>.\nCách dùng: <code>/language en</code> hoặc <code>/language vi</code>`,
    langUnsupported: 'Ngôn ngữ chưa hỗ trợ. Cách dùng: <code>/language en</code> hoặc <code>/language vi</code>',
    langSetEn: '🌐 Bot &amp; caption language set to <b>English (EN)</b>.',
    langSetVi: '🌐 Đã chuyển ngôn ngữ bot &amp; caption sang <b>Tiếng Việt (VI)</b>.',
    addchatUsage:
      'Cách dùng: <code>/addchat &lt;chat_id&gt;</code>\n<i>Nhờ người nhận gửi /id cho bot (hoặc forward bài từ channel sang @userinfobot) để lấy Chat ID.</i>',
    chatVerifyFailed: (id, err) =>
      `❌ Không truy cập được chat <code>${id}</code>: ${err}\n<i>Hãy đảm bảo bot đã làm Admin (với channel/nhóm) hoặc người dùng đã bấm /start với bot.</i>`,
    addedChat: (id, count, max, list) =>
      `✅ Đã thêm nơi nhận <code>${id}</code>.\n📬 Nơi nhận (${count}/${max}): ${list}\n\n<i>Lưu ý: với channel/nhóm, cần thêm bot làm Admin; với người dùng cá nhân, họ cần bấm /start với bot trước.</i>`,
    chatExists: (id) => `ℹ️ <code>${id}</code> đã có trong danh sách nhận.`,
    chatLimit: (max) =>
      `⚠️ Đã đạt giới hạn (${max} nơi nhận tối đa). Hãy xóa bớt bằng <code>/removechat &lt;id&gt;</code>.`,
    invalidChatId: (id) => `❌ Chat ID không hợp lệ: <code>${id}</code>`,
    removechatUsage: 'Cách dùng: <code>/removechat &lt;chat_id&gt;</code>',
    removedChat: (id, count, max, list) =>
      `🗑 Đã xóa nơi nhận <code>${id}</code>.\n📬 Nơi nhận (${count}/${max}): ${list}`,
    chatNotFound: (id) => `ℹ️ <code>${id}</code> không có trong danh sách nhận.`,
    checkingOne: (u) => `⏳ Đang quét <b>@${u}</b>...`,
    checkingAll: '⏳ Đang quét toàn bộ tài khoản...',
    checkAlreadyRunning: '⏳ Đang có một lượt quét khác chạy. Vui lòng thử lại sau ít giây.',
    checkDoneTitle: '<b>✅ Quét xong</b>',
    checkBaseline: (u, n) => `• @${u}: đã ghi nhận mốc baseline (${n} bài)`,
    checkSent: (u, sent, fetched) => `• @${u}: đã gửi ${sent} bài (quét được ${fetched})`,
    checkFailed: (err) => `❌ Quét thất bại: ${err}`,
    backfillUsage:
      'Cách dùng:\n• <code>/backfill @user [1-50] [force]</code>\n• <code>/backfill status</code>\n• <code>/backfill resume @user</code>\n• <code>/backfill cancel @user</code>',
    backfilling: (u, n) => `⏳ Đang kéo lại ${n} bài có media gần nhất của <b>@${u}</b>...`,
    backfillQueued: (u, n, sent) =>
      `<b>⏳ Đã tạo tác vụ kéo bù</b>\n• @${u}: đã gửi ${sent}/${n} bài. Phần còn lại sẽ tự động chạy tiếp qua cron.`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Kéo bù xong</b>\n• @${u}: đã gửi ${sent} bài (quét được ${fetched})`,
    backfillFailed: (err) => `❌ Kéo bù thất bại: ${err}`,
    backfillEmpty: 'Không có tác vụ kéo bù nào.',
    dlqEmpty: '✅ Hàng đợi DLQ đang trống.',
    dlqHeader: (n) => `<b>☠️ Hàng đợi lỗi DLQ (${n})</b>`,
    dlqHint: '<i>Dùng /retry &lt;tweet_id|all&gt; để thử gửi lại.</i>',
    checkNotMonitored: (u) => `ℹ️ <b>@${u}</b> chưa được theo dõi. Hãy dùng <code>/add @${u}</code> trước.`,
    sensitiveHeader: (mode) => `🔞 Chế độ nội dung nhạy cảm: <b>${mode.toUpperCase()}</b>`,
    sensitiveHelp: '<i>Cách dùng: /sensitive off | on | skip  ·  /sensitive @user off | on | skip | inherit</i>',
    sensitiveSetGlobal: (mode) => `🔞 Đã chuyển chế độ nội dung nhạy cảm toàn cục sang <b>${mode.toUpperCase()}</b>.`,
    sensitiveSetAccount: (u, mode) =>
      mode ? `🔞 Đã đặt chế độ nhạy cảm cho <b>@${u}</b>: <b>${mode.toUpperCase()}</b>.` : `🔞 Đã đặt <b>@${u}</b> kế thừa chế độ chung (<b>INHERIT</b>).`,
    sensitiveInvalid: 'Chế độ không hợp lệ. Dùng <code>off</code>, <code>on</code> (làm mờ spoiler), <code>skip</code>, hoặc <code>inherit</code>.',
    providersHeader: '<b>🔌 Trạng thái nguồn fallback Zero-Auth</b>',
    grabUsage: 'Cách dùng: <code>/grab &lt;x_status_url&gt;</code> (hoặc dán thẳng link bài X vào chat này).',
    grabbing: '⏳ Đang tải bài X qua pipeline zero-auth...',
    grabNotFound: '❌ Không lấy được media của bài X này trên tất cả nguồn fallback.',
    grabForwarded: (label) => `✅ Đã chuyển vào <b>${label}</b>.`,
    filterUsage: 'Cách dùng:\n• <code>/filter @user</code>\n• <code>/filter @user media photo,video,gif,voice,text</code>\n• <code>/filter @user reposts on|off|default</code>\n• <code>/filter @user replies on|off|default</code>\n• <code>/filter @user quotes on|off|default</code>\n• <code>/filter @user allow kw1,kw2|clear</code>\n• <code>/filter @user block kw1,kw2|clear</code>\n• <code>/filter @user reset</code>',
    filterUpdated: (u) => `✅ Đã cập nhật bộ lọc cho <b>@${u}</b>.`,
    accMonitored: (v) => `• Đang theo dõi: <b>${v ? 'có' : 'không'}</b>`,
    accXId: (id) => `• X User ID: <code>${id}</code>`,
    accAliases: (v) => `• Tên cũ: ${v}`,
    accSent: (n) => `• Đã gửi: <b>${n}</b>`,
    accLastTweet: (id) => `• Tweet mới nhất: <code>${id}</code>`,
    accErrors: (e, e404) => `• Lỗi liên tiếp: ${e} (404: ${e404})`,
    accSensitive: (m) => `• Nhạy cảm (sensitive): <b>${m}</b>`,
    retryUsage: 'Cách dùng: <code>/retry &lt;tweet_id|all&gt;</code>',
    retryDone: (n) => `🔁 Đã đưa <b>${n}</b> bài từ DLQ quay lại hàng đợi thử lại.`,
    logsEmpty: 'Không có bản ghi log nào khớp bộ lọc.',
    backupCaption: (accounts, media) =>
      `💾 Bản sao lưu D1 tw-to-tg (v2) — ${accounts} tài khoản, ${media} media đã theo dõi.`,
    backupFailed: (err) => `❌ Sao lưu thất bại: ${err}`,
    routeHeader: (count, max) => `<b>📬 Phân luồng tài khoản theo kênh (${count}/${max})</b>`,
    routeSub: 'Chọn kênh để bật/tắt tài khoản X muốn nhận:',
    routeEmpty: 'Chưa có kênh nhận nào. Forward 1 bài từ Channel vào đây hoặc dùng <code>/addchat &lt;chat_id&gt;</code>.',
    routeTip: '<i>Mẹo: chuyển tiếp (forward) 1 bài bất kỳ từ Channel vào đây để thêm nhanh bằng nút bấm.</i>',
    routeModeAll: '🌐 Tất cả',
    routeModeAllFull: '🌐 Tất cả tài khoản (tự nhận tài khoản mới thêm)',
    routeModeCustom: (selected, total) => `🎯 ${selected}/${total}`,
    routeModeCustomFull: (selected, total) => `🎯 Tùy chọn (${selected}/${total} tài khoản)`,
    routeModeMuted: (total) => `🔇 Tắt (0/${total})`,
    routeModeMutedFull: (total) => `🔇 Tạm tắt (0/${total} tài khoản)`,
    routeDisabledBadge: 'bị khóa',
    routeDisabledNote: '⛔ <i>Kênh đang bị tạm tắt (bot bị kick/mất quyền). Hãy cấp lại quyền cho bot rồi bấm Kích hoạt lại.</i>',
    routeCfgHeader: (label) => `⚙️ <b>${label}</b>`,
    routeCfgChatId: (id) => `🆔 Chat ID: <code>${id}</code>`,
    routeCfgMode: (mode) => `📌 Chế độ: ${mode}`,
    routeCfgHint: '<i>Thay đổi được lưu tự động ngay sau mỗi lần bấm.</i>',
    routeNoAccounts: 'Chưa có tài khoản X nào đang theo dõi. Dùng <code>/add @username</code> trước.',
    btnRefreshNames: '🔄 Làm mới tên kênh',
    btnClose: '✖️ Đóng',
    btnDone: '✖️ Xong',
    btnBackToChats: '⬅️ Danh sách kênh',
    btnPrev: '⬅️ Trước',
    btnNext: 'Sau ➡️',
    btnAll: '🌐 Tất cả',
    btnClearAll: '☐ Bỏ chọn hết',
    btnReenable: '🔁 Kích hoạt lại',
    btnAddThisChat: '➕ Thêm kênh này',
    btnConfigureChannel: '⚙️ Chọn tài khoản cho kênh này',
    btnOpenRouting: '⚙️ Mở phân luồng',
    btnForceAdd: (u) => `⚠️ Vẫn thêm @${u}`,
    toastForceAdded: (u) => `✅ Đã thêm @${u}`,
    toastRefreshed: 'Đã làm mới tên kênh',
    toastClosed: 'Đã đóng menu',
    toastChatNotFound: 'Kênh không còn tồn tại',
    toastAccountNotFound: 'Tài khoản không còn được theo dõi',
    toastToggledOn: (u) => `✅ Đã bật @${u}`,
    toastToggledOff: (u) => `☐ Đã tắt @${u}`,
    toastAllSet: '🌐 Đã đặt nhận tất cả tài khoản',
    toastCleared: '🔇 Đã bỏ chọn hết (tạm tắt)',
    toastReenabled: '✅ Đã kích hoạt lại kênh',
    toastReenableFailed: (err) => `❌ Không truy cập được kênh: ${err}`,
    toastChatAdded: '✅ Đã thêm kênh',
    toastChatExists: 'Kênh đã có trong danh sách',
    toastChatLimit: (max) => `Đã đạt giới hạn (${max} kênh)`,
    backfillNoRecipients: (u) =>
      `⚠️ <b>@${u}</b> hiện có <b>0 kênh nhận</b>.\nHãy chọn kênh trong <code>/route</code> trước rồi chạy lại <code>/backfill</code>.`,
    routingLabel: (list) => `• Kênh nhận: ${list}`,
  },
};

function getBotStrings(lang) {
  return BOT_STRINGS[lang === 'vi' ? 'vi' : 'en'];
}

function parseAdminIds(raw) {
  return new Set(
    String(raw || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

export function isAuthorizedUserId(userId, env) {
  const adminIds = parseAdminIds(env?.ADMIN_USER_ID);
  if (adminIds.size === 0) return false;
  const fromId = String(userId || '').trim();
  return Boolean(fromId && adminIds.has(fromId));
}

export function isAuthorizedMessage(message, env) {
  return isAuthorizedUserId(message?.from?.id, env);
}

export function isAuthorizedCallback(callbackQuery, env) {
  // Always validate callback_query.from.id (the user who clicked), NEVER callback_query.message.from.id (the bot).
  return isAuthorizedUserId(callbackQuery?.from?.id, env);
}

async function replyText(env, chatId, text, fetchImpl, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  return callTelegram(env.TELEGRAM_BOT_TOKEN, 'sendMessage', payload, fetchImpl);
}

async function editMessage(env, chatId, messageId, text, replyMarkup, fetchImpl) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }
  try {
    return await callTelegram(env.TELEGRAM_BOT_TOKEN, 'editMessageText', payload, fetchImpl);
  } catch (err) {
    if (/message is not modified/i.test(String(err?.message || ''))) {
      return { ok: true, notModified: true };
    }
    throw err;
  }
}

async function answerCallback(env, callbackQueryId, text = '', showAlert = false, fetchImpl = fetch) {
  if (!callbackQueryId) return;
  try {
    const payload = { callback_query_id: callbackQueryId };
    if (text) payload.text = String(text).slice(0, 190);
    if (showAlert) payload.show_alert = true;
    await callTelegram(env.TELEGRAM_BOT_TOKEN, 'answerCallbackQuery', payload, fetchImpl, false, {
      maxAttempts: 1,
      baseDelayMs: 0,
    });
  } catch {
    // Ignore expired/already-answered callback query errors
  }
}

function chatTypeIcon(chatType) {
  if (chatType === 'channel') return '📢';
  if (chatType === 'group' || chatType === 'supergroup') return '👥';
  if (chatType === 'private') return '👤';
  return '💬';
}

function truncateLabel(text, maxLen = 22) {
  const str = String(text || '').trim();
  if (str.length <= maxLen) return str;
  return str.slice(0, Math.max(1, maxLen - 1)) + '…';
}

function formatChatLabel(chat) {
  const base = chat?.title ? String(chat.title) : String(chat?.rawChatId || chat?.chatId || '');
  if (chat?.threadId) {
    const topicPart = chat.topicTitle ? String(chat.topicTitle) : `#${chat.threadId}`;
    return `${base} › 🧵 ${topicPart}`;
  }
  return base;
}

function formatChatModeShort(chat, totalAccounts, s) {
  if (chat.status !== 'active') return s.routeDisabledBadge;
  if (chat.allowedAccounts === null) return s.routeModeAll;
  if (chat.allowedAccounts.length === 0) return s.routeModeMuted(totalAccounts);
  return s.routeModeCustom(chat.allowedAccounts.length, totalAccounts);
}

function formatChatModeFull(chat, totalAccounts, s) {
  if (chat.allowedAccounts === null) return s.routeModeAllFull;
  if (chat.allowedAccounts.length === 0) return s.routeModeMutedFull(totalAccounts);
  return s.routeModeCustomFull(chat.allowedAccounts.length, totalAccounts);
}

async function hydrateMissingChatTitles(db, env, chats, fetchImpl, { force = false } = {}) {
  const targets = chats.filter((c) => force || !c.title).slice(0, 8);
  for (const c of targets) {
    try {
      const lookupId = c.rawChatId || parseRecipientTarget(c.chatId).chatId;
      const info = await callTelegram(
        env.TELEGRAM_BOT_TOKEN,
        'getChat',
        { chat_id: lookupId },
        fetchImpl,
        false,
        { maxAttempts: 1, baseDelayMs: 0 }
      );
      const title = info?.result?.title || info?.result?.username || info?.result?.first_name || null;
      const chatType = info?.result?.type || null;
      if (title || chatType) {
        await updateRecipientChatMeta(db, c.chatId, { title, chatType });
      }
    } catch {
      // Skip inaccessible chats cleanly so UI still renders
    }
  }
}

async function renderChannelListView(
  db,
  env,
  lang,
  { hydrate = false, forceHydrate = false, fetchImpl = fetch } = {}
) {
  const s = getBotStrings(lang);
  let [chats, monitored] = await Promise.all([
    listRecipientChats(db, env, { includeDisabled: true }),
    listMonitoredAccountsWithMeta(db, env),
  ]);
  if (hydrate && chats.length) {
    await hydrateMissingChatTitles(db, env, chats, fetchImpl, { force: forceHydrate });
    chats = await listRecipientChats(db, env, { includeDisabled: true });
  }
  const totalAccounts = monitored.length;
  const maxRecipients = getMaxRecipients(env);

  const lines = [s.routeHeader(chats.length, maxRecipients)];
  if (!chats.length) {
    lines.push('', s.routeEmpty);
    return { text: lines.join('\n'), replyMarkup: null };
  }

  lines.push(s.routeSub, '');
  const keyboard = [];
  for (const chat of chats) {
    const icon = chat.status === 'active' ? chatTypeIcon(chat.chatType) : '⛔';
    const label = formatChatLabel(chat);
    const modeShort = formatChatModeShort(chat, totalAccounts, s);
    lines.push(`• ${icon} <b>${escapeHtml(label)}</b> — ${modeShort}`);
    keyboard.push([
      {
        text: `${icon} ${truncateLabel(label, 20)} · ${modeShort}`,
        callback_data: `rt:c:${chat.chatId}:0`,
      },
    ]);
  }
  lines.push('', s.routeTip);
  keyboard.push([
    { text: s.btnRefreshNames, callback_data: 'rt:rf' },
    { text: s.btnClose, callback_data: 'rt:x' },
  ]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

async function renderChannelConfigView(db, env, chatId, page, lang) {
  const s = getBotStrings(lang);
  const [chat, monitored] = await Promise.all([
    getRecipientChat(db, env, chatId),
    listMonitoredAccountsWithMeta(db, env),
  ]);
  if (!chat) return null;

  const totalAccounts = monitored.length;
  const totalPages = Math.max(1, Math.ceil(totalAccounts / ROUTE_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(totalPages - 1, Number(page) || 0));
  const start = safePage * ROUTE_PAGE_SIZE;
  const slice = monitored.slice(start, start + ROUTE_PAGE_SIZE);

  const label = formatChatLabel(chat);
  const icon = chat.status === 'active' ? chatTypeIcon(chat.chatType) : '⛔';
  const lines = [
    s.routeCfgHeader(`${icon} ${escapeHtml(label)}`),
    s.routeCfgChatId(escapeHtml(chat.chatId)),
    s.routeCfgMode(formatChatModeFull(chat, totalAccounts, s)),
  ];
  if (chat.status !== 'active') {
    lines.push('', s.routeDisabledNote);
  }
  if (!totalAccounts) {
    lines.push('', s.routeNoAccounts);
  } else {
    lines.push('', s.routeCfgHint);
  }

  const keyboard = [];
  if (chat.status !== 'active') {
    keyboard.push([{ text: s.btnReenable, callback_data: `rt:en:${chat.chatId}` }]);
  }

  const allowedSet = chat.allowedAccounts === null ? null : new Set(chat.allowedAccounts);
  for (let i = 0; i < slice.length; i += 2) {
    const row = [];
    for (const acc of slice.slice(i, i + 2)) {
      const checked = allowedSet === null || allowedSet.has(acc.accountKey);
      const statusSuffix =
        acc.status === 'paused'
          ? ' ⏸'
          : acc.status === 'protected'
            ? ' 🔒'
            : acc.status === 'error' || acc.status === 'suspended'
              ? ' ⚠️'
              : '';
      row.push({
        text: `${checked ? '✅' : '☐'} @${acc.username}${statusSuffix}`,
        callback_data: `rt:t:${chat.chatId}:${acc.accountKey}:${safePage}`,
      });
    }
    keyboard.push(row);
  }

  if (totalPages > 1) {
    const prevPage = safePage > 0 ? safePage - 1 : safePage;
    const nextPage = safePage < totalPages - 1 ? safePage + 1 : safePage;
    keyboard.push([
      { text: s.btnPrev, callback_data: safePage > 0 ? `rt:c:${chat.chatId}:${prevPage}` : 'rt:noop' },
      { text: `${safePage + 1} / ${totalPages}`, callback_data: 'rt:noop' },
      { text: s.btnNext, callback_data: safePage < totalPages - 1 ? `rt:c:${chat.chatId}:${nextPage}` : 'rt:noop' },
    ]);
  }

  const isAll = chat.allowedAccounts === null;
  const isMuted = Array.isArray(chat.allowedAccounts) && chat.allowedAccounts.length === 0;
  keyboard.push([
    { text: isAll ? `• ${s.btnAll} •` : s.btnAll, callback_data: `rt:all:${chat.chatId}:${safePage}` },
    { text: isMuted ? `• ${s.btnClearAll} •` : s.btnClearAll, callback_data: `rt:none:${chat.chatId}:${safePage}` },
  ]);
  keyboard.push([
    { text: lang === 'vi' ? '🎛 Loại media' : '🎛 Media types', callback_data: `cm:o:${chat.chatId}` },
  ]);
  keyboard.push([
    { text: s.btnBackToChats, callback_data: 'rt:ls' },
    { text: s.btnDone, callback_data: 'rt:x' },
  ]);

  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard } };
}

const CONTENT_TYPE_LABELS = {
  photo: { en: '📷 Photo', vi: '📷 Ảnh' },
  video: { en: '🎬 Video', vi: '🎬 Video' },
  gif: { en: '🎞 GIF', vi: '🎞 GIF' },
  voice: { en: '🎙 Voice', vi: '🎙 Voice' },
  text: { en: '📝 Text', vi: '📝 Chữ' },
};

async function renderChatMediaOverview(db, env, lang) {
  const isVi = lang === 'vi';
  const [globalSet, chats] = await Promise.all([
    getDefaultMediaTypes(db, env),
    listRecipientChats(db, env, { includeDisabled: true }),
  ]);
  const globalCsv = VALID_CONTENT_TYPES.filter((t) => globalSet.has(t)).join(',');
  const lines = [
    isVi ? '<b>🎛 Cấu hình loại media theo kênh/topic</b>' : '<b>🎛 Media types by chat/topic</b>',
    isVi
      ? `• Mặc định toàn cục: <code>${escapeHtml(globalCsv)}</code>`
      : `• Global default: <code>${escapeHtml(globalCsv)}</code>`,
    '',
  ];
  const keyboard = [];
  if (!chats.length) {
    lines.push(isVi ? '<i>Chưa có kênh nhận nào.</i>' : '<i>No recipient chats configured.</i>');
  } else {
    for (const c of chats) {
      const label = formatChatLabel(c);
      const val = c.allowedMediaTypes
        ? `<code>${escapeHtml(c.allowedMediaTypes)}</code>`
        : isVi
          ? `<i>kế thừa (${escapeHtml(globalCsv)})</i>`
          : `<i>inherit (${escapeHtml(globalCsv)})</i>`;
      lines.push(`• <b>${escapeHtml(label)}</b> — ${val}`);
      keyboard.push([
        {
          text: `🎛 ${truncateLabel(label, 28)}`,
          callback_data: `cm:o:${c.chatId}`,
        },
      ]);
    }
  }
  lines.push(
    '',
    isVi
      ? 'Cách dùng:\n• <code>/chatmedia default photo,video,gif</code>\n• <code>/chatmedia &lt;chat_id[_topic_id]&gt; photo,video,gif,voice,text</code>\n• <code>/chatmedia &lt;chat_id[_topic_id]&gt; inherit</code>'
      : 'Usage:\n• <code>/chatmedia default photo,video,gif</code>\n• <code>/chatmedia &lt;chat_id[_topic_id]&gt; photo,video,gif,voice,text</code>\n• <code>/chatmedia &lt;chat_id[_topic_id]&gt; inherit</code>'
  );
  return {
    text: lines.join('\n'),
    replyMarkup: keyboard.length ? { inline_keyboard: keyboard } : null,
  };
}

async function renderChannelMediaTypesView(db, env, targetChatId, draftMask, lang) {
  const isVi = lang === 'vi';
  const [chat, globalSet] = await Promise.all([
    getRecipientChat(db, env, targetChatId),
    getDefaultMediaTypes(db, env),
  ]);
  if (!chat) return null;

  const savedMask = chat.allowedMediaTypes
    ? contentTypesToMask(parseContentTypes(chat.allowedMediaTypes, DEFAULT_CONTENT_TYPES))
    : contentTypesToMask(globalSet);
  const currentMask = draftMask === null || draftMask === undefined ? savedMask : Number(draftMask) & 31;
  const isDirty = draftMask !== null && draftMask !== undefined && currentMask !== savedMask;
  const globalCsv = VALID_CONTENT_TYPES.filter((t) => globalSet.has(t)).join(',');
  const activeList = maskToContentTypes(currentMask);

  const lines = [
    isVi
      ? `<b>🎛 Loại media — ${escapeHtml(formatChatLabel(chat))}</b>`
      : `<b>🎛 Media types — ${escapeHtml(formatChatLabel(chat))}</b>`,
    `ID: <code>${escapeHtml(chat.chatId)}</code>`,
    chat.allowedMediaTypes
      ? isVi
        ? `Trạng thái lưu: <b>Override</b> (<code>${escapeHtml(chat.allowedMediaTypes)}</code>)`
        : `Saved mode: <b>Override</b> (<code>${escapeHtml(chat.allowedMediaTypes)}</code>)`
      : isVi
        ? `Trạng thái lưu: <b>Kế thừa</b> (<code>${escapeHtml(globalCsv)}</code>)`
        : `Saved mode: <b>Inherit</b> (<code>${escapeHtml(globalCsv)}</code>)`,
    isVi
      ? `Đang chọn: <code>${escapeHtml(activeList.join(',') || 'none')}</code>`
      : `Draft selection: <code>${escapeHtml(activeList.join(',') || 'none')}</code>`,
  ];
  if (isDirty) {
    lines.push(
      '',
      isVi
        ? '⚠️ <b>Chưa lưu — nhấn Lưu để áp dụng</b>'
        : '⚠️ <b>Unsaved changes — tap Save to apply</b>'
    );
  }

  const toggleBtn = (type) => {
    const bit = CONTENT_TYPE_BITS[type];
    const on = (currentMask & bit) !== 0;
    const nextMask = currentMask ^ bit;
    const lbl = CONTENT_TYPE_LABELS[type][isVi ? 'vi' : 'en'];
    return {
      text: `${on ? '✅' : '☐'} ${lbl}`,
      callback_data: `cm:t:${chat.chatId}:${nextMask}`,
    };
  };

  const keyboard = [
    [toggleBtn('photo'), toggleBtn('video'), toggleBtn('gif')],
    [toggleBtn('voice'), toggleBtn('text')],
    [
      { text: isVi ? '💾 Lưu' : '💾 Save', callback_data: `cm:s:${chat.chatId}:${currentMask}` },
      { text: isVi ? '↩️ Kế thừa' : '↩️ Inherit', callback_data: `cm:i:${chat.chatId}` },
      { text: isVi ? '✖ Hủy' : '✖ Cancel', callback_data: `cm:c:${chat.chatId}` },
    ],
  ];
  return { text: lines.join('\n'), replyMarkup: { inline_keyboard: keyboard }, savedMask, currentMask, isDirty };
}

function formatHelp(lang, maxRecipients = DEFAULT_MAX_RECIPIENTS) {
  const s = getBotStrings(lang);
  const lines = s.helpLines.map((line) => line.replace('{MAX}', String(maxRecipients)));
  return [s.helpTitle, '', ...lines].join('\n');
}

const RISK_BADGE = {
  SAFE: '🟢 SAFE',
  MODERATE: '🟡 MODERATE',
  HIGH: '🔴 HIGH RISK',
};

async function renderTimezoneView(db, env, lang, { prefix = '' } = {}) {
  const isVi = lang === 'vi';
  const tzSpec = await getEffectiveTimezone(db, env, lang);
  const parsed = parseTimezoneSpec(tzSpec);
  const nowStr = formatLocalTime(Date.now(), tzSpec, { includeDate: true, includeSeconds: true });
  const lines = [];
  if (prefix) lines.push(prefix, '');
  lines.push(
    isVi ? '<b>🕒 Múi giờ hiển thị</b>' : '<b>🕒 Display Timezone</b>',
    isVi
      ? `• Hiện tại: <b>${escapeHtml(parsed.label || tzSpec)}</b> (<code>${escapeHtml(tzSpec)}</code>)`
      : `• Current: <b>${escapeHtml(parsed.label || tzSpec)}</b> (<code>${escapeHtml(tzSpec)}</code>)`,
    isVi
      ? `• Giờ hiện tại: <code>${escapeHtml(nowStr)}</code>`
      : `• Current time: <code>${escapeHtml(nowStr)}</code>`,
    '',
    isVi
      ? '<i>Chọn nhanh bên dưới hoặc gõ <code>/tz +7</code> / <code>/tz Asia/Ho_Chi_Minh</code>.</i>'
      : '<i>Pick a preset below or run <code>/tz +7</code> / <code>/tz Asia/Ho_Chi_Minh</code>.</i>'
  );
  const replyMarkup = {
    inline_keyboard: [
      TIMEZONE_PRESETS.slice(0, 3).map((p) => ({
        text: p.spec === tzSpec ? `• ${p.label} •` : p.label,
        callback_data: `tz:set:${p.spec}`,
      })),
      TIMEZONE_PRESETS.slice(3).map((p) => ({
        text: p.spec === tzSpec ? `• ${p.label} •` : p.label,
        callback_data: `tz:set:${p.spec}`,
      })),
    ],
  };
  return { text: lines.join('\n'), replyMarkup, tzSpec };
}

async function renderProvidersView(db, env, lang, { prefix = '' } = {}) {
  const s = getBotStrings(lang);
  const isVi = lang === 'vi';
  const [states, pendingCount, tzSpec] = await Promise.all([
    getAllProviderStates(db, env),
    getPendingTweetsCount(db),
    getEffectiveTimezone(db, env, lang),
  ]);
  const lines = [prefix ? `${prefix}\n\n${s.providersHeader}` : s.providersHeader, ''];
  let hasNonClosed = false;

  for (const [name, st] of Object.entries(states)) {
    const icon = !st.enabled ? '⚪' : st.state === 'open' ? '🔴' : st.state === 'half-open' ? '🟡' : '🟢';
    if (st.enabled && (st.state !== 'closed' || st.failures > 0)) {
      hasNonClosed = true;
    }
    let detail;
    if (!st.enabled) {
      detail = 'disabled';
    } else {
      const waitText = st.state === 'open' && st.openUntil ? formatWaitAndLocalTime(st.openUntil, tzSpec, lang) : '';
      const untilPart = st.openUntil
        ? waitText
          ? isVi
            ? ` · còn ${waitText}`
            : ` · reopens in ${waitText}`
          : ` until ${formatLocalTime(st.openUntil, tzSpec, { includeSeconds: true })}`
        : '';
      detail = `${st.state}${st.failures ? ` (fail=${st.failures})` : ''}${untilPart}`;
    }
    const m = st.metrics;
    let metricsSuffix = '';
    if (m && m.totalRequests > 0) {
      const okPct = Math.round((m.successCount / m.totalRequests) * 100);
      const extras = [];
      if (m.badSchemaCount > 0) extras.push(`bad=${m.badSchemaCount}`);
      if (m.empty200Count > 0) extras.push(`empty=${m.empty200Count}`);
      metricsSuffix = ` · ${okPct}% OK (${m.avgLatencyMs}ms${extras.length ? ', ' + extras.join(', ') : ''})`;
    }
    lines.push(`${icon} <b>${escapeHtml(name)}</b> — ${escapeHtml(detail)}${metricsSuffix}`);
  }

  lines.push(
    '',
    `📥 Pending hydration: <b>${pendingCount}</b>`,
    `<i>Commands: <code>/providers reset [name|all]</code> · <code>/providers shadow @user</code></i>`
  );

  const replyMarkup = hasNonClosed
    ? {
        inline_keyboard: [
          [{ text: isVi ? '🔄 Reset tất cả CB' : '🔄 Reset all CBs', callback_data: 'pv:rs:all' }],
        ],
      }
    : null;
  return { text: lines.join('\n'), replyMarkup, states, pendingCount };
}

function buildPollKeyboard(currentSec) {
  const presets = [300, 600, 900, 1800, 3600];
  return {
    inline_keyboard: [
      presets.map((sec) => ({
        text: sec === currentSec ? `• ${formatInterval(sec)} •` : formatInterval(sec),
        callback_data: `pl:g:${sec}`,
      })),
    ],
  };
}

async function renderPollView(db, env, lang, { simulateSec = null } = {}) {
  const isVi = lang === 'vi';
  const [globalIntervalSec, accounts, recipients, stats7d] = await Promise.all([
    getGlobalPollIntervalSec(db, env),
    listMonitoredAccountsForPolling(db, env),
    getEffectiveRecipients(db, env),
    getPollRunStats(db, 168),
  ]);
  const cronTickMinutes = getCronTickMinutes(env);
  const adaptiveBounds = getAdaptiveBounds(env);
  const budget = calculateResourceBudget({
    accounts,
    globalIntervalSec,
    cronTickMinutes,
    activeChats: recipients.length || 1,
    avgSubreqPerAccount: stats7d.avgSubreqPerAccount,
    simulateGlobalIntervalSec: simulateSec,
    adaptiveMinSec: adaptiveBounds.minSec,
    adaptiveMaxSec: adaptiveBounds.maxSec,
  });

  const isSim = simulateSec !== null && simulateSec !== undefined;
  const header = isSim
    ? isVi
      ? `<b>🧮 Mô phỏng tài nguyên (Global = ${formatInterval(simulateSec)})</b>`
      : `<b>🧮 Resource Simulation (Global = ${formatInterval(simulateSec)})</b>`
    : isVi
      ? `<b>⏱ Lập lịch Polling &amp; Tài nguyên CF Free Tier</b>`
      : `<b>⏱ Polling Scheduler &amp; CF Free Tier Budget</b>`;

  const lines = [
    header,
    `• Global interval: <b>${formatInterval(globalIntervalSec)}</b> · Cron tick: <b>${cronTickMinutes}m</b>`,
    `• Accounts: <b>${budget.accountCount}</b> (global: ${budget.globalCount}, fixed: ${budget.fixedCount}, adaptive: ${budget.adaptiveCount})`,
    `• Risk: <b>${RISK_BADGE[budget.risk] || budget.risk}</b>`,
    `• Polls/day: <b>${budget.pollsPerDay.toLocaleString('en-US')}</b> · Subreq/day: <b>~${budget.estSubreqPerDay.toLocaleString('en-US')}</b>`,
  ];

  if (budget.adaptiveCount > 0 || budget.fixedCount > 0) {
    lines.push(
      isVi
        ? `• Ước tính tiết kiệm so với tất cả @ ${formatInterval(budget.globalIntervalSec)}: <b>${budget.estSavedPollsPct}%</b> (baseline: ${budget.baselinePollsPerDay.toLocaleString('en-US')} polls/day)`
        : `• Est. savings vs all @ ${formatInterval(budget.globalIntervalSec)}: <b>${budget.estSavedPollsPct}%</b> (baseline: ${budget.baselinePollsPerDay.toLocaleString('en-US')} polls/day)`
    );
  }

  lines.push(
    `• Burst/tick (staggered): <b>${budget.burstStaggered}/40</b> (no stagger: ${budget.burstNoStagger})`,
    `• D1 reads/day: <b>~${budget.estD1ReadsPerDay.toLocaleString('en-US')}</b> (${budget.d1ReadsPct}%)`,
    `• D1 writes/day: <b>~${budget.estD1WritesPerDay.toLocaleString('en-US')}</b> (${budget.d1WritesPct}%)`
  );

  if (budget.belowCronTickWarning) {
    lines.push(
      '',
      isVi
        ? `⚠️ <i>Global interval nhỏ hơn cron tick (${cronTickMinutes}m). Đổi <code>crons = ["*/1 * * * *"]</code> và <code>CRON_TICK_MINUTES = "1"</code> trong <code>wrangler.toml</code> nếu muốn quét nhanh hơn.</i>`
        : `⚠️ <i>Global interval is below cron tick (${cronTickMinutes}m). Set <code>crons = ["*/1 * * * *"]</code> and <code>CRON_TICK_MINUTES = "1"</code> in <code>wrangler.toml</code> for faster ticks.</i>`
    );
  }

  const fixedList = accounts.filter((a) => a.pollMode === 'fixed').slice(0, 6);
  if (fixedList.length) {
    lines.push(
      '',
      isVi ? '<b>📌 Tài khoản Fixed (không bị Global ghi đè):</b>' : '<b>📌 Fixed accounts (isolated from Global):</b>',
      ...fixedList.map((a) => `• @${escapeHtml(a.username)}: <b>${formatInterval(a.pollIntervalSec || globalIntervalSec)}</b>`)
    );
  }

  const adaptiveList = accounts.filter((a) => a.pollMode === 'adaptive').slice(0, 6);
  if (adaptiveList.length) {
    lines.push(
      '',
      isVi
        ? `<b>⚡ Tài khoản Adaptive (${formatInterval(adaptiveBounds.minSec)}–${formatInterval(adaptiveBounds.maxSec)}):</b>`
        : `<b>⚡ Adaptive accounts (${formatInterval(adaptiveBounds.minSec)}–${formatInterval(adaptiveBounds.maxSec)}):</b>`,
      ...adaptiveList.map((a) => {
        const tier = getAdaptiveTierInfo(a.adaptiveIntervalSec, adaptiveBounds);
        return `• @${escapeHtml(a.username)}: <b>${tier.label} (${formatInterval(tier.intervalSec)})</b>`;
      })
    );
  }

  lines.push(
    '',
    isVi
      ? '<i>Lệnh: /poll set 10m · /poll @user adaptive|fixed 5m|global · /poll all adaptive|global · /poll budget 15m · /poll stats [7d|30d|@user]</i>'
      : '<i>Usage: /poll set 10m · /poll @user adaptive|fixed 5m|global · /poll all adaptive|global · /poll budget 15m · /poll stats [7d|30d|@user]</i>'
  );

  return {
    text: lines.join('\n'),
    replyMarkup: isSim ? null : buildPollKeyboard(globalIntervalSec),
    budget,
  };
}

async function formatAccountsList(db, env, lang) {
  const s = getBotStrings(lang);
  const accounts = await getEffectiveAccounts(db, env);
  const recipients = await getEffectiveRecipients(db, env);
  const accountsMap = await listAccountsMap(db);
  const { totalActiveChats, byAccount } = await getRecipientCountsByAccount(db, env);
  const sendAsDoc = await getEffectiveSendAsDocument(db, env);
  const sensitiveMode = await getEffectiveSensitiveMode(db, env);
  const maxRecipients = getMaxRecipients(env);
  const langUpper = lang.toUpperCase();
  const recList = recipients.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') || s.none;
  const lines = [
    s.listHeader(accounts.length),
    `${s.docLine(sendAsDoc)} · 🔞 <b>${sensitiveMode.toUpperCase()}</b> · ${s.langLabel(langUpper)}`,
    s.recipientsLabel(recipients.length, maxRecipients, recList),
    '',
  ];

  if (!accounts.length) {
    lines.push(s.noAccounts);
    return lines.join('\n');
  }

  for (const username of accounts) {
    const key = normUser(username);
    const info = accountsMap[key];
    const icon = STATUS_ICON[info?.status || 'active'] || '🟢';
    const subCount = (byAccount[key] || []).length;
    const routeTag =
      totalActiveChats > 0 && subCount === 0
        ? `⚠️ 0/${totalActiveChats}`
        : totalActiveChats > 1
          ? `📬 ${subCount}/${totalActiveChats}`
          : null;

    if (!info || (!info.lastCheckedAt && !info.lastTweetId && !info.lastError)) {
      const suffix = routeTag ? ` · ${routeTag}` : '';
      lines.push(`${icon} <b>@${escapeHtml(username)}</b> — ${s.pendingBaseline}${suffix}`);
      continue;
    }
    const parts = [
      info.status !== 'active' ? info.status : null,
      s.sentLabel(Number(info.sentCount) || 0),
      routeTag,
    ].filter(Boolean);
    if (info.lastTweetId) parts.push(s.lastLabel(escapeHtml(info.lastTweetId)));
    if (info.lastErrorCode) parts.push(escapeHtml(info.lastErrorCode));
    else if (info.lastError) parts.push(s.errLabel(escapeHtml(redactSecrets(info.lastError, env))));
    lines.push(`${icon} <b>@${escapeHtml(username)}</b> — ${parts.join(' · ')}`);
  }

  return lines.join('\n');
}

function sanitizeUsernameInput(input) {
  return String(input || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter|fxtwitter|fixupx|vxtwitter)\.com\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#]/)[0];
}

function parseCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].split('@')[0].slice(1).toLowerCase();
  return { cmd, args: parts.slice(1) };
}

export async function setupTelegramWebhook(request, env, { fetchImpl = fetch } = {}) {
  const origin = new URL(request.url).origin;
  const webhookUrl = `${origin}/webhook`;
  const secret = await deriveWebhookSecret(env);

  const payload = {
    url: webhookUrl,
    allowed_updates: ['message', 'callback_query'],
  };
  if (secret) payload.secret_token = secret;

  await callTelegram(env.TELEGRAM_BOT_TOKEN, 'setWebhook', payload, fetchImpl);
  await callTelegram(env.TELEGRAM_BOT_TOKEN, 'setMyCommands', { commands: BOT_COMMANDS }, fetchImpl);

  // Auto-save worker public origin so signed /dl buttons work without extra env config (v0.9.0)
  let publicUrlSaved = false;
  if (env?.STATE_DB && /^https?:\/\//i.test(origin)) {
    try {
      const db = await initStorage(env);
      await setWorkerPublicUrl(db, origin);
      publicUrlSaved = true;
    } catch {
      publicUrlSaved = false;
    }
  }

  return {
    webhookUrl,
    webhookSet: true,
    commandsSet: true,
    publicUrlSaved,
    secretProtected: Boolean(secret),
    adminRestricted: parseAdminIds(env?.ADMIN_USER_ID).size > 0,
  };
}

function formatNextCronEstimate(cronTickMinutes, remaining, estBatch, lang, nowMs = Date.now(), tzSpec = 'UTC') {
  const tickMin = Math.max(1, Number(cronTickMinutes) || 5);
  const nextTickMs = computeNextCronTickMs(tickMin, nowMs);
  const waitMin = Math.max(1, Math.ceil((nextTickMs - nowMs) / 60000));
  const localClock = formatLocalTime(nextTickMs, tzSpec, { includeDate: false, includeTzLabel: true });
  const rem = Math.max(0, Number(remaining) || 0);
  const batch = Math.max(1, Number(estBatch) || 3);
  const ticksNeeded = Math.max(1, Math.ceil(rem / batch));
  const etaMin = waitMin + (ticksNeeded - 1) * tickMin;
  if (lang === 'vi') {
    return `gửi tiếp sau ~<b>${waitMin} phút</b> (lúc ~<code>${escapeHtml(localClock)}</code>) · dự kiến ~<b>${ticksNeeded}</b> lượt (~<b>${etaMin} phút</b>)`;
  }
  return `next batch in ~<b>${waitMin}m</b> (at ~<code>${escapeHtml(localClock)}</code>) · est. ~<b>${ticksNeeded}</b> tick(s) (~<b>${etaMin}m</b>)`;
}

async function renderBackfillStatusView(db, env, lang) {
  const isVi = lang === 'vi';
  const [jobs, tzSpec] = await Promise.all([
    listBackfillJobs(db, 10),
    getEffectiveTimezone(db, env, lang),
  ]);
  if (!jobs.length) {
    return { text: getBotStrings(lang).backfillEmpty, replyMarkup: null };
  }
  const cronTickMinutes = getCronTickMinutes(env);
  const lines = [
    isVi ? `<b>⏳ Tác vụ kéo bù (${jobs.length})</b>` : `<b>⏳ Backfill Jobs (${jobs.length})</b>`,
    '',
  ];
  const buttons = [];
  for (const j of jobs) {
    const icon =
      j.status === 'done'
        ? '✅'
        : j.status === 'running' || j.status === 'queued'
          ? '⏳'
          : j.status === 'paused'
            ? '⏸'
            : '⏹';
    const forceTag = Number(j.force_resend) ? ' [FORCE]' : '';
    const rem = Math.max(0, (Number(j.requested_count) || 0) - (Number(j.delivered_count) || 0));
    const skipped = Number(j.skipped_count) || 0;
    const upd = j.updated_at ? `<code>${escapeHtml(formatLocalTime(j.updated_at, tzSpec, { includeDate: true, includeTzLabel: true }))}</code>` : '';
    let line = `${icon} <b>@${escapeHtml(j.username)}</b>${forceTag} — <b>${escapeHtml(j.status)}</b> (${j.delivered_count}/${j.requested_count})`;
    if (skipped > 0) line += isVi ? ` · bỏ qua ${skipped}` : ` · skipped ${skipped}`;
    if (j.completed_reason) line += ` · <i>${escapeHtml(j.completed_reason)}</i>`;
    if (upd) line += ` · ${upd}`;
    if ((j.status === 'running' || j.status === 'queued') && rem > 0) {
      line += `\n   └ ${formatNextCronEstimate(cronTickMinutes, rem, 6, lang, Date.now(), tzSpec)}`;
    }
    if (j.last_error) {
      line += `\n   └ ⚠️ <code>${escapeHtml(redactSecrets(String(j.last_error).slice(0, 140), env))}</code>`;
    }
    lines.push(line);

    if (j.status === 'running' || j.status === 'queued') {
      buttons.push([
        {
          text: isVi ? `🔄 Thử lại @${j.username}` : `🔄 Retry @${j.username}`,
          callback_data: safeCallbackData('bf:rt:', j.job_id),
        },
        {
          text: isVi ? `⏹ Hủy @${j.username}` : `⏹ Cancel @${j.username}`,
          callback_data: safeCallbackData('bf:c:', j.job_id),
        },
      ]);
    } else if (j.status === 'paused' || j.status === 'cancelled') {
      buttons.push([
        {
          text: isVi ? `▶️ Tiếp tục @${j.username}` : `▶️ Resume @${j.username}`,
          callback_data: safeCallbackData('bf:r:', j.job_id),
        },
      ]);
    }
  }
  const replyMarkup = buttons.length ? { inline_keyboard: buttons.slice(0, 6) } : null;
  return { text: lines.join('\n'), replyMarkup };
}

function buildCheckRetryMarkup(targetKey, failedAccounts, lang) {
  const isVi = lang === 'vi';
  const rows = [];
  if (targetKey && targetKey !== '_all' && targetKey !== '_failed') {
    rows.push([
      {
        text: isVi ? `🔄 Thử lại @${targetKey}` : `🔄 Retry @${targetKey}`,
        callback_data: safeCallbackData('ck:rt:', targetKey),
      },
    ]);
  } else if (Array.isArray(failedAccounts) && failedAccounts.length === 1) {
    const f = failedAccounts[0];
    rows.push([
      {
        text: isVi ? `🔄 Thử lại @${f.username}` : `🔄 Retry @${f.username}`,
        callback_data: safeCallbackData('ck:rt:', f.accountKey),
      },
      {
        text: isVi ? '🔄 Quét lại tất cả' : '🔄 Retry all',
        callback_data: 'ck:rt:_all',
      },
    ]);
  } else if (Array.isArray(failedAccounts) && failedAccounts.length > 1) {
    rows.push([
      {
        text: isVi ? `🔄 Thử lại ${failedAccounts.length} nick lỗi` : `🔄 Retry ${failedAccounts.length} failed`,
        callback_data: 'ck:rt:_failed',
      },
      {
        text: isVi ? '🔄 Quét lại tất cả' : '🔄 Retry all',
        callback_data: 'ck:rt:_all',
      },
    ]);
  }
  return rows.length ? { inline_keyboard: rows } : null;
}

async function executeCheckAndReply({
  db,
  env,
  lang,
  chatId,
  statusMsgId = null,
  singleUser = null,
  onlyAccounts = null,
  retryTarget = '_all',
  fetchImpl = fetch,
  runPollFn = null,
  pollAccountFn = null,
}) {
  const s = getBotStrings(lang);
  const isVi = lang === 'vi';
  const tzSpec = await getEffectiveTimezone(db, env, lang);
  const cronTickMinutes = getCronTickMinutes(env);
  const checkStartMs = Date.now();
  const elapsedSec = () => ((Date.now() - checkStartMs) / 1000).toFixed(1);

  const finishCheckReply = async (text, replyMarkup = null) => {
    if (statusMsgId) {
      try {
        await editMessage(env, chatId, statusMsgId, text, replyMarkup, fetchImpl);
        return;
      } catch {
        // Fall back to sending a new message if editing fails
      }
    }
    await replyText(env, chatId, text, fetchImpl, replyMarkup);
  };

  try {
    let results;
    let skipped = null;
    let skippedOpenUntil = null;

    if (Array.isArray(onlyAccounts) && pollAccountFn) {
      const runId = `bot_check_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const startedAt = new Date().toISOString();
      const startMs = Date.now();
      const logger = createLogger({ env, runId, db });
      const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
      const locked = await acquirePollLock(db, 'poll', runId, 'bot', 90);
      if (!locked) {
        const desc = describeError(ErrorCodes.LOCK_BUSY, { lang, tzSpec, cronTickMinutes });
        await finishCheckReply(
          isVi ? `⏳ ${desc.title}\n• ${desc.advice}` : `⏳ ${desc.title}\n• ${desc.advice}`,
          { inline_keyboard: [[{ text: isVi ? '🔄 Thử lại' : '🔄 Retry', callback_data: safeCallbackData('ck:rt:', retryTarget) }]] }
        );
        return;
      }
      results = [];
      let totalFetched = 0;
      let totalDelivered = 0;
      let totalFailed = 0;
      const failedKeys = [];
      try {
        for (const acc of onlyAccounts) {
          if (!budget.canSpend(3)) {
            results.push({ username: acc.username, accountKey: acc.accountKey, deferred: true, reason: ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED });
            break;
          }
          try {
            const r = await pollAccountFn(acc, db, env, {
              fetchImpl,
              budget,
              logger,
              interactive: true,
              singleAccountInteractive: onlyAccounts.length === 1,
              source: 'bot',
              runId,
            });
            results.push(r);
            totalFetched += r.fetched || 0;
            totalDelivered += r.deliveredTweets || 0;
            totalFailed += r.failedTweets || 0;
          } catch (err) {
            const errCode = err?.errorCode || 'POLL_ERROR';
            const safeMsg = redactSecrets(err.message || err, env).slice(0, 300);
            failedKeys.push(acc.accountKey);
            results.push({ username: acc.username, accountKey: acc.accountKey, error: safeMsg, errorCode: errCode, errObj: err });
            if (!err?.isBudgetExceeded) {
              await recordAccountDailyStat(db, acc.accountKey, { isError: true });
              await logger.recordError({ component: 'fx', accountKey: acc.accountKey, errorCode: errCode, reason: safeMsg });
              const blockedStatus =
                errCode === ErrorCodes.FX_403_SUSPENDED
                  ? 'suspended'
                  : errCode === ErrorCodes.FX_403_PROTECTED
                    ? 'protected'
                    : null;
              await recordAccountFailure(db, acc.accountKey, {
                errorCode: errCode,
                errorMessage: safeMsg,
                is404: errCode === ErrorCodes.FX_404_NOT_FOUND,
                isPermanentBlock: Boolean(blockedStatus),
                blockedStatus,
              });
            }
          }
        }
        await recordPollRun(db, {
          runId,
          source: 'bot',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          accountsTotal: onlyAccounts.length,
          failedAccounts: failedKeys,
          fetched: totalFetched,
          delivered: totalDelivered,
          failed: totalFailed,
          deferred: 0,
          subrequestsUsed: budget.used,
        });
      } finally {
        await releasePollLock(db, 'poll', runId);
      }
    } else if (singleUser && pollAccountFn) {
      const row = await resolveAccountRow(db, singleUser);
      const runId = `bot_check_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const startedAt = new Date().toISOString();
      const startMs = Date.now();
      const logger = createLogger({ env, runId, db });
      const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
      const locked = await acquirePollLock(db, 'poll', runId, 'bot', 90);
      if (!locked) {
        const desc = describeError(ErrorCodes.LOCK_BUSY, { lang, tzSpec, cronTickMinutes });
        await finishCheckReply(
          `${s.checkAlreadyRunning}\n• ${escapeHtml(desc.advice)}`,
          { inline_keyboard: [[{ text: isVi ? '🔄 Thử lại' : '🔄 Retry', callback_data: safeCallbackData('ck:rt:', normUser(singleUser)) }]] }
        );
        return;
      }
      try {
        const r = await pollAccountFn(row || singleUser, db, env, {
          fetchImpl,
          budget,
          logger,
          interactive: true,
          singleAccountInteractive: true,
          source: 'bot',
          runId,
        });
        results = [r];
        await recordPollRun(db, {
          runId,
          source: 'bot',
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startMs,
          accountsTotal: 1,
          failedAccounts: [],
          fetched: r.fetched || 0,
          delivered: r.deliveredTweets || 0,
          failed: r.failedTweets || 0,
          deferred: r.deferred ? 1 : 0,
          subrequestsUsed: budget.used,
        });
      } catch (err) {
        const errCode = err?.errorCode || 'POLL_ERROR';
        if (!err?.isBudgetExceeded) {
          await recordAccountDailyStat(db, row?.accountKey || singleUser, { isError: true });
        }
        await logger.recordError({
          component: 'fx',
          accountKey: row?.accountKey || singleUser,
          errorCode: errCode,
          reason: err.message,
        });
        const blockedStatus =
          errCode === ErrorCodes.FX_403_SUSPENDED
            ? 'suspended'
            : errCode === ErrorCodes.FX_403_PROTECTED
              ? 'protected'
              : null;
        const failState = await recordAccountFailure(db, row?.accountKey || singleUser, {
          errorCode: errCode,
          errorMessage: redactSecrets(err.message, env),
          is404: errCode === ErrorCodes.FX_404_NOT_FOUND,
          isPermanentBlock: Boolean(blockedStatus),
          blockedStatus,
        });
        err._failState = failState;
        throw err;
      } finally {
        await releasePollLock(db, 'poll', runId);
      }
    } else {
      const outcome = await runPollFn(env, {
        fetchImpl,
        source: 'bot',
        interactive: true,
        maxDurationMs: 20000,
      });
      if (Array.isArray(outcome)) {
        results = outcome;
      } else {
        skipped = outcome?.skipped || null;
        skippedOpenUntil = outcome?.openUntil || null;
        results = Array.isArray(outcome?.results) ? outcome.results : [];
      }
    }

    if (skipped === 'already_running') {
      const desc = describeError(ErrorCodes.LOCK_BUSY, { lang, tzSpec, cronTickMinutes });
      await finishCheckReply(
        `${s.checkAlreadyRunning}\n• ${escapeHtml(desc.advice)}`,
        { inline_keyboard: [[{ text: isVi ? '🔄 Thử lại' : '🔄 Retry', callback_data: safeCallbackData('ck:rt:', retryTarget) }]] }
      );
      return;
    }
    if (skipped === 'circuit_open') {
      const desc = describeError(ErrorCodes.CIRCUIT_OPEN, { lang, tzSpec, openUntil: skippedOpenUntil, cronTickMinutes });
      const msg = isVi
        ? `🔴 <b>${escapeHtml(desc.title)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`
        : `🔴 <b>${escapeHtml(desc.title)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`;
      const resetMarkup = {
        inline_keyboard: [
          [
            {
              text: isVi ? '🔄 Reset CB & Quét lại' : '🔄 Reset CB & Retry',
              callback_data: safeCallbackData('pv:rs:ck:', retryTarget),
            },
          ],
        ],
      };
      await finishCheckReply(msg, resetMarkup);
      return;
    }

    const failedAccounts = [];
    const summary = results
      .map((r) => {
        if (r.deferred && r.reason === 'TIME_BUDGET_EXCEEDED') {
          failedAccounts.push({ username: r.username, accountKey: r.accountKey || normUser(r.username) });
          return isVi
            ? `• @${escapeHtml(r.username)}: ⏱ tạm hoãn (tránh treo — cron sẽ quét tiếp)`
            : `• @${escapeHtml(r.username)}: ⏱ deferred (time guard — cron will finish)`;
        }
        if (r.deferred && r.reason === ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED) {
          failedAccounts.push({ username: r.username, accountKey: r.accountKey || normUser(r.username) });
          const desc = describeError(ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED, { lang, tzSpec, cronTickMinutes });
          return `• @${escapeHtml(r.username)}: ${escapeHtml(desc.shortLabel)}`;
        }
        if (r.error) {
          if (r.errorCode === ErrorCodes.FX_403_PROTECTED) {
            return `• @${escapeHtml(r.username)}: 🔒 protected`;
          }
          if (r.errorCode === ErrorCodes.FX_403_SUSPENDED) {
            return `• @${escapeHtml(r.username)}: 🚫 suspended`;
          }
          failedAccounts.push({ username: r.username, accountKey: r.accountKey || normUser(r.username) });
          const desc = describeError(r.errObj || r.errorCode || 'POLL_ERROR', {
            lang,
            tzSpec,
            cronTickMinutes,
            rawMessage: redactSecrets(r.error, env),
          });
          return `• @${escapeHtml(r.username)}: ${escapeHtml(desc.shortLabel)} (<code>${escapeHtml(desc.code)}</code>)`;
        }
        if (r.baseline) return s.checkBaseline(escapeHtml(r.username), r.fetched);
        return s.checkSent(escapeHtml(r.username), r.deliveredTweets, r.fetched);
      })
      .join('\n');

    const markup = buildCheckRetryMarkup(singleUser ? normUser(singleUser) : null, failedAccounts, lang);
    await finishCheckReply(`${s.checkDoneTitle} (${elapsedSec()}s)\n${summary || s.none}`, markup);
  } catch (err) {
    const errCode = err?.errorCode || 'POLL_ERROR';
    const targetCb = singleUser ? normUser(singleUser) : retryTarget || '_all';
    if (errCode === ErrorCodes.CIRCUIT_OPEN) {
      const desc = describeError(err, { lang, tzSpec, openUntil: err.openUntil, cronTickMinutes });
      const msg = isVi
        ? `🔴 <b>${escapeHtml(desc.title)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`
        : `🔴 <b>${escapeHtml(desc.title)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`;
      const resetMarkup = {
        inline_keyboard: [
          [
            {
              text: isVi ? '🔄 Reset CB & Quét lại' : '🔄 Reset CB & Retry',
              callback_data: safeCallbackData('pv:rs:ck:', targetCb),
            },
          ],
        ],
      };
      await finishCheckReply(msg, resetMarkup);
    } else if (singleUser && errCode === ErrorCodes.FX_403_PROTECTED) {
      await finishCheckReply(`${s.checkDoneTitle} (${elapsedSec()}s)\n• @${escapeHtml(singleUser)}: 🔒 protected`);
    } else if (singleUser && errCode === ErrorCodes.FX_403_SUSPENDED) {
      await finishCheckReply(`${s.checkDoneTitle} (${elapsedSec()}s)\n• @${escapeHtml(singleUser)}: 🚫 suspended`);
    } else {
      const desc = describeError(err, {
        lang,
        tzSpec,
        nextPollAt: err?._failState?.nextPollAt || null,
        cronTickMinutes,
        rawMessage: redactSecrets(err.message, env),
      });
      const detail = isVi
        ? `${s.checkFailed(escapeHtml(desc.title))} (${elapsedSec()}s)\n• Nguyên nhân: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`
        : `${s.checkFailed(escapeHtml(desc.title))} (${elapsedSec()}s)\n• Cause: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`;
      const retryMarkup = {
        inline_keyboard: [
          [
            {
              text: isVi ? `🔄 Thử lại${singleUser ? ` @${singleUser}` : ''}` : `🔄 Retry${singleUser ? ` @${singleUser}` : ''}`,
              callback_data: safeCallbackData('ck:rt:', targetCb),
            },
          ],
        ],
      };
      await finishCheckReply(detail, retryMarkup);
    }
  }
}

async function executeBackfillBatchAndReply({
  db,
  env,
  lang,
  chatId,
  statusMsgId = null,
  jobRow,
  targetRow,
  targetRecipients = [],
  force = false,
  fetchImpl = fetch,
  pollAccountFn = null,
  processBackfillJobFn = null,
}) {
  const s = getBotStrings(lang);
  const isVi = lang === 'vi';
  const tzSpec = await getEffectiveTimezone(db, env, lang);
  const cronTickMinutes = getCronTickMinutes(env);
  const jobId = jobRow.job_id;
  const count = Math.max(1, Number(jobRow.requested_count) || 2);
  const deliveredSoFar = Math.max(0, Number(jobRow.delivered_count) || 0);
  const remaining = Math.max(1, count - deliveredSoFar);
  const runId = `bot_bf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const logger = createLogger({ env, runId, db });
  const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);

  const finishBfReply = async (text, replyMarkup = null) => {
    if (statusMsgId) {
      try {
        await editMessage(env, chatId, statusMsgId, text, replyMarkup, fetchImpl);
        return;
      } catch {
        // Fall back to sending a new reply if editing fails
      }
    }
    await replyText(env, chatId, text, fetchImpl, replyMarkup);
  };

  const cancelMarkup = {
    inline_keyboard: [
      [
        {
          text: isVi ? '⏹ Hủy tác vụ' : '⏹ Cancel job',
          callback_data: safeCallbackData('bf:c:', jobId),
        },
      ],
    ],
  };

  const locked = await acquirePollLock(db, 'poll', runId, 'bot_backfill', 90);
  if (!locked) {
    const estText = formatNextCronEstimate(cronTickMinutes, remaining, 6, lang, Date.now(), tzSpec);
    const queuedMsg = isVi
      ? `<b>⏳ Đã xếp hàng kéo bù — @${escapeHtml(targetRow.username)}</b>${force ? ' [FORCE]' : ''}\n• Đang có lượt quét khác chạy.\n• ${estText}\n• Bot sẽ tự nhắn báo khi hoàn tất.`
      : `<b>⏳ Backfill queued — @${escapeHtml(targetRow.username)}</b>${force ? ' [FORCE]' : ''}\n• Another poll is currently running.\n• ${estText}\n• You will be notified automatically when finished.`;
    const queuedMarkup = {
      inline_keyboard: [
        [
          { text: isVi ? '🔄 Thử lại ngay' : '🔄 Retry now', callback_data: safeCallbackData('bf:rt:', jobId) },
          { text: isVi ? '⏹ Hủy tác vụ' : '⏹ Cancel job', callback_data: safeCallbackData('bf:c:', jobId) },
        ],
      ],
    };
    await finishBfReply(queuedMsg, queuedMarkup);
    return { jobId, queued: true };
  }

  try {
    if (processBackfillJobFn) {
      const bfRes = await processBackfillJobFn(jobRow, db, env, {
        fetchImpl,
        budget,
        logger,
        maxPerBatch: Math.min(8, remaining),
        maxDurationMs: 18000,
        force,
        runId,
      });
      await clearBackfillRetryMeta(db, jobId);
      await recordPollRun(db, {
        runId,
        source: 'bot_backfill',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        accountsTotal: 1,
        failedAccounts: [],
        fetched: bfRes.fetched || 0,
        delivered: bfRes.deliveredTweets || 0,
        failed: 0,
        deferred: bfRes.status === 'running' ? 1 : 0,
        subrequestsUsed: budget.used,
      });

      const chatsLabel =
        Array.isArray(bfRes.targetChatLabels) && bfRes.targetChatLabels.length
          ? escapeHtml(bfRes.targetChatLabels.join(', '))
          : '';
      const dateRange =
        bfRes.oldestSentAt && bfRes.newestSentAt
          ? bfRes.oldestSentAt === bfRes.newestSentAt
            ? bfRes.newestSentAt
            : `${bfRes.oldestSentAt} → ${bfRes.newestSentAt}`
          : '';
      const lines = [];
      if (bfRes.status === 'done') {
        lines.push(
          isVi
            ? `<b>✅ Kéo bù hoàn tất — @${escapeHtml(bfRes.username)}</b>${force ? ' [FORCE]' : ''}`
            : `<b>✅ Backfill done — @${escapeHtml(bfRes.username)}</b>${force ? ' [FORCE]' : ''}`
        );
        const reasonText = isVi
          ? bfRes.completedReason === 'requested_met'
            ? 'đủ số lượng yêu cầu'
            : bfRes.completedReason === 'no_pending_media'
              ? 'không còn bài chưa gửi trong kênh này'
              : 'đã hết bài trên timeline X'
          : bfRes.completedReason === 'requested_met'
            ? 'requested count reached'
            : bfRes.completedReason === 'no_pending_media'
              ? 'no pending media for target chat(s)'
              : 'reached end of X timeline';
        lines.push(
          isVi
            ? `• Đã gửi: <b>${bfRes.deliveredCount}/${bfRes.requestedCount}</b> bài (${reasonText})${chatsLabel ? ` → ${chatsLabel}` : ''}`
            : `• Delivered: <b>${bfRes.deliveredCount}/${bfRes.requestedCount}</b> tweet(s) (${reasonText})${chatsLabel ? ` → ${chatsLabel}` : ''}`
        );
      } else {
        lines.push(
          isVi
            ? `<b>⏳ Đang kéo bù — @${escapeHtml(bfRes.username)}</b>${force ? ' [FORCE]' : ''}`
            : `<b>⏳ Backfill in progress — @${escapeHtml(bfRes.username)}</b>${force ? ' [FORCE]' : ''}`
        );
        lines.push(
          isVi
            ? `• Đã gửi: <b>${bfRes.deliveredCount}/${bfRes.requestedCount}</b> bài${chatsLabel ? ` → ${chatsLabel}` : ''}`
            : `• Delivered: <b>${bfRes.deliveredCount}/${bfRes.requestedCount}</b> tweet(s)${chatsLabel ? ` → ${chatsLabel}` : ''}`
        );
      }
      if (dateRange) {
        lines.push(isVi ? `• Khoảng ngày: <code>${escapeHtml(dateRange)}</code>` : `• Date range: <code>${escapeHtml(dateRange)}</code>`);
      }
      const skippedTotal = Number(bfRes.skippedTotal ?? bfRes.skippedAlreadySent) || 0;
      if (skippedTotal > 0 || bfRes.skippedFiltered > 0 || bfRes.skippedNsfw > 0) {
        const partsSkipped = [];
        if (skippedTotal > 0) partsSkipped.push(isVi ? `${skippedTotal} đã có trong kênh` : `${skippedTotal} already sent`);
        if (bfRes.skippedFiltered > 0) partsSkipped.push(isVi ? `${bfRes.skippedFiltered} bị lọc` : `${bfRes.skippedFiltered} filtered`);
        if (bfRes.skippedNsfw > 0) partsSkipped.push(isVi ? `${bfRes.skippedNsfw} NSFW` : `${bfRes.skippedNsfw} NSFW`);
        lines.push(isVi ? `• Đã bỏ qua: ${partsSkipped.join(', ')}` : `• Skipped: ${partsSkipped.join(', ')}`);
        if (!force && skippedTotal > 0 && bfRes.deliveredTweets === 0) {
          lines.push(
            isVi
              ? `• <i>Dùng <code>/backfill @${escapeHtml(bfRes.username)} ${count} force</code> nếu muốn gửi lại.</i>`
              : `• <i>Use <code>/backfill @${escapeHtml(bfRes.username)} ${count} force</code> to resend.</i>`
          );
        }
      }
      if (bfRes.status === 'running') {
        const rem = Math.max(0, bfRes.requestedCount - bfRes.deliveredCount);
        const estText = formatNextCronEstimate(
          cronTickMinutes,
          rem,
          Math.max(3, Math.floor(12 / Math.max(1, targetRecipients.length))),
          lang,
          Date.now(),
          tzSpec
        );
        lines.push(
          isVi
            ? `• Còn lại: <b>${rem}</b> bài — ${estText}\n• Bot sẽ tự nhắn báo khi hoàn tất.`
            : `• Remaining: <b>${rem}</b> — ${estText}\n• You will be notified automatically when finished.`
        );
        await finishBfReply(lines.join('\n'), cancelMarkup);
      } else {
        await finishBfReply(lines.join('\n'));
      }
      return bfRes;
    }

    const r = await pollAccountFn(targetRow, db, env, { backfill: count, fetchImpl, budget, logger });
    await clearBackfillRetryMeta(db, jobId);
    await recordPollRun(db, {
      runId,
      source: 'bot_backfill',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startMs,
      accountsTotal: 1,
      failedAccounts: [],
      fetched: r.fetched || 0,
      delivered: r.deliveredTweets || 0,
      failed: r.failedTweets || 0,
      deferred: r.deferred ? 1 : 0,
      subrequestsUsed: budget.used,
    });
    await updateBackfillJobStatus(db, jobId, 'done', { clearError: true });
    await finishBfReply(s.backfillDone(escapeHtml(r.username), r.deliveredTweets, r.fetched));
    return r;
  } catch (err) {
    const errorCode = err?.errorCode || 'BACKFILL_ERROR';
    const safeErr = redactSecrets(err.message, env);
    const transient = isTransientErrorCode(errorCode);
    const nextStatus = transient ? 'running' : 'paused';
    await updateBackfillJobStatus(db, jobId, nextStatus, { lastError: safeErr.slice(0, 300) }).catch(() => {});
    await logger.recordError({
      component: 'backfill',
      accountKey: targetRow.accountKey,
      errorCode,
      reason: err.message,
    });
    const desc = describeError(err, {
      lang,
      tzSpec,
      openUntil: err?.openUntil || null,
      cronTickMinutes,
      rawMessage: safeErr,
    });

    if (errorCode === ErrorCodes.CIRCUIT_OPEN) {
      const resetMarkup = {
        inline_keyboard: [
          [
            {
              text: isVi ? '🔄 Reset CB & Thử lại' : '🔄 Reset CB & Retry',
              callback_data: safeCallbackData('pv:rs:bf:', jobId),
            },
            {
              text: isVi ? '⏹ Hủy tác vụ' : '⏹ Cancel job',
              callback_data: safeCallbackData('bf:c:', jobId),
            },
          ],
        ],
      };
      await finishBfReply(
        isVi
          ? `🔴 <b>${escapeHtml(desc.title)} — @${escapeHtml(targetRow.username)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`
          : `🔴 <b>${escapeHtml(desc.title)} — @${escapeHtml(targetRow.username)}</b>\n• ${escapeHtml(desc.cause)}\n• ${escapeHtml(desc.advice)}`,
        resetMarkup
      );
      return { jobId, status: nextStatus, errorCode };
    }

    const actionMarkup = {
      inline_keyboard: [
        [
          {
            text: isVi ? '🔄 Thử lại ngay' : '🔄 Retry now',
            callback_data: safeCallbackData('bf:rt:', jobId),
          },
          {
            text: isVi ? '⏹ Hủy tác vụ' : '⏹ Cancel job',
            callback_data: safeCallbackData('bf:c:', jobId),
          },
        ],
      ],
    };
    const msg = transient
      ? isVi
        ? `<b>⏳ Tạm lỗi — sẽ tự thử lại — @${escapeHtml(targetRow.username)}</b>\n• Nguyên nhân: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`
        : `<b>⏳ Temporary error — will auto-retry — @${escapeHtml(targetRow.username)}</b>\n• Cause: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`
      : isVi
        ? `<b>⏸ Kéo bù tạm dừng — @${escapeHtml(targetRow.username)}</b>\n• Nguyên nhân: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`
        : `<b>⏸ Backfill paused — @${escapeHtml(targetRow.username)}</b>\n• Cause: ${escapeHtml(desc.cause)} [<code>${escapeHtml(desc.code)}</code>]\n• ${escapeHtml(desc.advice)}`;
    await finishBfReply(msg, actionMarkup);
    return { jobId, status: nextStatus, errorCode };
  } finally {
    await releasePollLock(db, 'poll', runId);
  }
}

export async function handleCallbackQuery(
  callbackQuery,
  env,
  { ctx = null, fetchImpl = fetch, runPollFn = null, pollAccountFn = null, processBackfillJobFn = null } = {}
) {
  const cbId = callbackQuery?.id;
  const chatId = callbackQuery?.message?.chat?.id;
  const messageId = callbackQuery?.message?.message_id;
  const data = String(callbackQuery?.data || '');

  if (parseAdminIds(env?.ADMIN_USER_ID).size === 0) {
    await answerCallback(env, cbId, 'Admin access is not configured.', true, fetchImpl);
    return { handled: false, unauthorized: true, reason: 'admin_not_configured' };
  }

  if (!isAuthorizedCallback(callbackQuery, env)) {
    await answerCallback(env, cbId, 'Unauthorized', true, fetchImpl);
    return { handled: false, unauthorized: true };
  }

  if (!chatId || !messageId) {
    await answerCallback(env, cbId, '', false, fetchImpl);
    return { handled: false };
  }

  if (data === 'rt:noop') {
    await answerCallback(env, cbId, '', false, fetchImpl);
    return { handled: true, action: 'rt:noop' };
  }

  const db = await initStorage(env);
  const lang = await getEffectiveLanguage(db, env);
  const s = getBotStrings(lang);

  if (data === 'rt:x') {
    await Promise.all([
      editMessage(env, chatId, messageId, `✅ ${s.toastClosed}`, { inline_keyboard: [] }, fetchImpl),
      answerCallback(env, cbId, s.toastClosed, false, fetchImpl),
    ]);
    return { handled: true, action: 'rt:x' };
  }

  if (data === 'rt:ls' || data === 'rt:rf') {
    const forceHydrate = data === 'rt:rf';
    const view = await renderChannelListView(db, env, lang, {
      hydrate: forceHydrate,
      forceHydrate,
      fetchImpl,
    });
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, forceHydrate ? s.toastRefreshed : '', false, fetchImpl),
    ]);
    return { handled: true, action: data };
  }

  const parts = data.split(':');
  if (parts[0] === 'cm' && parts.length >= 3) {
    const isVi = lang === 'vi';
    const subAction = parts[1];

    if (subAction === 'o') {
      const targetChatId = parts.slice(2).join(':');
      const view = await renderChannelMediaTypesView(db, env, targetChatId, null, lang);
      if (!view) {
        await answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl);
        return { handled: true, action: 'cm:o', ok: false };
      }
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, '', false, fetchImpl),
      ]);
      return { handled: true, action: 'cm:o', ok: true, targetChatId };
    }

    if (subAction === 't' && parts.length >= 4) {
      // Stateless toggle: 0 D1 writes!
      const nextMask = Number(parts[parts.length - 1]) & 31;
      const targetChatId = parts.slice(2, -1).join(':');
      const view = await renderChannelMediaTypesView(db, env, targetChatId, nextMask, lang);
      if (!view) {
        await answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl);
        return { handled: true, action: 'cm:t', ok: false };
      }
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, '', false, fetchImpl),
      ]);
      return { handled: true, action: 'cm:t', ok: true, targetChatId, mask: nextMask };
    }

    if (subAction === 's' && parts.length >= 4) {
      const mask = Number(parts[parts.length - 1]) & 31;
      const targetChatId = parts.slice(2, -1).join(':');
      if (mask === 0) {
        await answerCallback(
          env,
          cbId,
          isVi ? 'Chọn ít nhất 1 loại media trước khi lưu.' : 'Select at least 1 media type before saving.',
          true,
          fetchImpl
        );
        return { handled: true, action: 'cm:s', ok: false, reason: 'empty_mask' };
      }
      const types = maskToContentTypes(mask);
      const saved = await setChatAllowedMediaTypes(db, env, targetChatId, types);
      if (!saved.updated) {
        await answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl);
        return { handled: true, action: 'cm:s', ok: false };
      }
      const view = await renderChannelMediaTypesView(db, env, targetChatId, null, lang);
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, isVi ? `✅ Đã lưu: ${saved.allowedMediaTypes}` : `✅ Saved: ${saved.allowedMediaTypes}`, false, fetchImpl),
      ]);
      return { handled: true, action: 'cm:s', ok: true, targetChatId, allowedMediaTypes: saved.allowedMediaTypes };
    }

    if (subAction === 'i') {
      const targetChatId = parts.slice(2).join(':');
      const saved = await setChatAllowedMediaTypes(db, env, targetChatId, null);
      if (!saved.updated) {
        await answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl);
        return { handled: true, action: 'cm:i', ok: false };
      }
      const view = await renderChannelMediaTypesView(db, env, targetChatId, null, lang);
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, isVi ? '↩️ Đã đặt về kế thừa' : '↩️ Reset to inherit', false, fetchImpl),
      ]);
      return { handled: true, action: 'cm:i', ok: true, targetChatId, allowedMediaTypes: null };
    }

    if (subAction === 'c') {
      const targetChatId = parts.slice(2).join(':');
      const backView = await renderChannelConfigView(db, env, targetChatId, 0, lang);
      if (backView) {
        await Promise.all([
          editMessage(env, chatId, messageId, backView.text, backView.replyMarkup, fetchImpl),
          answerCallback(env, cbId, isVi ? 'Đã hủy thay đổi' : 'Changes discarded', false, fetchImpl),
        ]);
      } else {
        await answerCallback(env, cbId, isVi ? 'Đã hủy' : 'Cancelled', false, fetchImpl);
      }
      return { handled: true, action: 'cm:c', ok: true, targetChatId };
    }
  }

  if (parts[0] === 'rt' && parts[1] === 'c' && parts.length >= 4) {
    const targetChatId = parts[2];
    const page = Number(parts[3]) || 0;
    const view = await renderChannelConfigView(db, env, targetChatId, page, lang);
    if (!view) {
      const listView = await renderChannelListView(db, env, lang);
      await Promise.all([
        editMessage(env, chatId, messageId, listView.text, listView.replyMarkup, fetchImpl),
        answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl),
      ]);
      return { handled: true, action: 'rt:c', missing: true };
    }
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, '', false, fetchImpl),
    ]);
    return { handled: true, action: 'rt:c', targetChatId, page };
  }

  if (parts[0] === 'rt' && parts[1] === 't' && parts.length >= 5) {
    const targetChatId = parts[2];
    const accountKey = parts[3];
    const page = Number(parts[4]) || 0;
    const toggleRes = await toggleChatAllowedAccount(db, env, targetChatId, accountKey);
    if (!toggleRes.updated) {
      if (toggleRes.reason === 'chat_not_found') {
        const listView = await renderChannelListView(db, env, lang);
        await Promise.all([
          editMessage(env, chatId, messageId, listView.text, listView.replyMarkup, fetchImpl),
          answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl),
        ]);
      } else {
        const view = await renderChannelConfigView(db, env, targetChatId, page, lang);
        const tasks = [answerCallback(env, cbId, s.toastAccountNotFound, true, fetchImpl)];
        if (view) tasks.push(editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl));
        await Promise.all(tasks);
      }
      return { handled: true, action: 'rt:t', updated: false };
    }
    const view = await renderChannelConfigView(db, env, targetChatId, page, lang);
    const toast = toggleRes.enabled ? s.toastToggledOn(toggleRes.accountKey) : s.toastToggledOff(toggleRes.accountKey);
    const tasks = [answerCallback(env, cbId, toast, false, fetchImpl)];
    if (view) tasks.push(editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl));
    await Promise.all(tasks);
    return { handled: true, action: 'rt:t', updated: true, enabled: toggleRes.enabled, targetChatId, accountKey };
  }

  if (parts[0] === 'rt' && (parts[1] === 'all' || parts[1] === 'none') && parts.length >= 4) {
    const targetChatId = parts[2];
    const page = Number(parts[3]) || 0;
    const nextValue = parts[1] === 'all' ? null : [];
    const setRes = await setChatAllowedAccounts(db, env, targetChatId, nextValue);
    if (!setRes.updated) {
      const listView = await renderChannelListView(db, env, lang);
      await Promise.all([
        editMessage(env, chatId, messageId, listView.text, listView.replyMarkup, fetchImpl),
        answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl),
      ]);
      return { handled: true, action: `rt:${parts[1]}`, updated: false };
    }
    const view = await renderChannelConfigView(db, env, targetChatId, page, lang);
    const tasks = [answerCallback(env, cbId, parts[1] === 'all' ? s.toastAllSet : s.toastCleared, false, fetchImpl)];
    if (view) tasks.push(editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl));
    await Promise.all(tasks);
    return { handled: true, action: `rt:${parts[1]}`, updated: true, targetChatId };
  }

  if (parts[0] === 'rt' && parts[1] === 'en' && parts.length >= 3) {
    const targetChatId = parts[2];
    const parsedTarget = parseRecipientTarget(targetChatId);
    try {
      const info = await callTelegram(
        env.TELEGRAM_BOT_TOKEN,
        'getChat',
        { chat_id: parsedTarget.chatId },
        fetchImpl,
        false,
        { maxAttempts: 1, baseDelayMs: 0 }
      );
      await updateRecipientChatMeta(db, targetChatId, {
        title: info?.result?.title || info?.result?.username || info?.result?.first_name || undefined,
        chatType: info?.result?.type || undefined,
        status: 'active',
      });
      const view = await renderChannelConfigView(db, env, targetChatId, 0, lang);
      const tasks = [answerCallback(env, cbId, s.toastReenabled, false, fetchImpl)];
      if (view) tasks.push(editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl));
      await Promise.all(tasks);
      return { handled: true, action: 'rt:en', updated: true, targetChatId };
    } catch (err) {
      await answerCallback(
        env,
        cbId,
        s.toastReenableFailed(redactSecrets(err.message, env)),
        true,
        fetchImpl
      );
      return { handled: true, action: 'rt:en', updated: false, targetChatId };
    }
  }

  if (parts[0] === 'ch' && parts[1] === 'add' && parts.length >= 3) {
    const rawChatId = String(parts[2] || '').trim();
    const parsedTarget = parseRecipientTarget(rawChatId);
    const maxRecipients = getMaxRecipients(env);
    if (!parsedTarget.valid) {
      await answerCallback(env, cbId, s.invalidChatId(rawChatId), true, fetchImpl);
      return { handled: true, action: 'ch:add', added: false };
    }
    let meta = { threadId: parsedTarget.threadId };
    try {
      const info = await callTelegram(env.TELEGRAM_BOT_TOKEN, 'getChat', { chat_id: parsedTarget.chatId }, fetchImpl);
      meta = {
        ...meta,
        title: info?.result?.title || info?.result?.username || info?.result?.first_name || null,
        chatType: info?.result?.type || null,
      };
    } catch (err) {
      const safeErr = redactSecrets(err.message, env);
      await Promise.all([
        editMessage(
          env,
          chatId,
          messageId,
          s.chatVerifyFailed(escapeHtml(rawChatId), escapeHtml(safeErr)),
          null,
          fetchImpl
        ),
        answerCallback(env, cbId, s.toastReenableFailed(safeErr), true, fetchImpl),
      ]);
      return { handled: true, action: 'ch:add', added: false };
    }

    const res = await addRecipientChat(db, env, rawChatId, maxRecipients, meta);
    const configMarkup = {
      inline_keyboard: [[{ text: s.btnConfigureChannel, callback_data: `rt:c:${res.chatId}:0` }]],
    };
    if (res.added) {
      const list = res.chats.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ');
      await Promise.all([
        editMessage(
          env,
          chatId,
          messageId,
          s.addedChat(escapeHtml(res.chatId), res.chats.length, maxRecipients, list),
          configMarkup,
          fetchImpl
        ),
        answerCallback(env, cbId, s.toastChatAdded, false, fetchImpl),
      ]);
      return { handled: true, action: 'ch:add', added: true, chatId: res.chatId };
    }
    if (res.reason === 'exists') {
      await Promise.all([
        editMessage(env, chatId, messageId, s.chatExists(escapeHtml(res.chatId)), configMarkup, fetchImpl),
        answerCallback(env, cbId, s.toastChatExists, false, fetchImpl),
      ]);
      return { handled: true, action: 'ch:add', added: false, reason: 'exists' };
    }
    if (res.reason === 'limit') {
      await answerCallback(env, cbId, s.toastChatLimit(maxRecipients), true, fetchImpl);
      return { handled: true, action: 'ch:add', added: false, reason: 'limit' };
    }
    await answerCallback(env, cbId, s.invalidChatId(rawChatId), true, fetchImpl);
    return { handled: true, action: 'ch:add', added: false };
  }

  if (parts[0] === 'gr' && parts[1] === 'f' && parts.length >= 4) {
    const tweetId = parts[2];
    const targetKey = parts[3];
    const targetChat = await getRecipientChat(db, env, targetKey);
    if (!targetChat) {
      await answerCallback(env, cbId, s.toastChatNotFound, true, fetchImpl);
      return { handled: true, action: 'gr:f', ok: false };
    }
    const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
    const wrappedFetch = budget.wrapFetch(fetchImpl);
    try {
      const allowedTypes = new Set(VALID_CONTENT_TYPES);
      const includeQuoteMedia = String(env.INCLUDE_QUOTE_MEDIA || 'false').toLowerCase() === 'true';
      const tweet = await fetchSingleTweetWithFallback('i', tweetId, db, env, {
        allowedTypes,
        includeQuoteMedia,
        fetchImpl: wrappedFetch,
      });
      if (!tweet) {
        await answerCallback(env, cbId, s.grabNotFound, true, fetchImpl);
        return { handled: true, action: 'gr:f', ok: false };
      }
      const sendAsDocument = await getEffectiveSendAsDocument(db, env);
      const sensitiveMode = await getEffectiveSensitiveMode(db, env);
      const videoConfig = await getEffectiveVideoConfig(db, env);
      const workerPublicUrl = await getEffectiveWorkerPublicUrl(db, env);
      const includeAltText = String(env.INCLUDE_ALT_TEXT || 'false').toLowerCase() === 'true';
      await deliverTweet(tweet, { [targetChat.chatId]: tweet.media }, env, {
        fetchImpl: wrappedFetch,
        sendAsDocument,
        language: lang,
        sensitiveMode,
        includeAltText,
        sendDelayMs: 0,
        videoConfig,
        runContext: { largeVideoUploads: 0, maxLargeVideoUploads: 5 },
        workerPublicUrl,
        budget,
      });
      await answerCallback(env, cbId, s.grabForwarded(formatChatLabel(targetChat)), false, fetchImpl);
      return { handled: true, action: 'gr:f', ok: true, tweetId, targetKey: targetChat.chatId };
    } catch (err) {
      if (err?.isBudgetExceeded) {
        const msg =
          lang === 'vi'
            ? '⚠️ Đã chạm giới hạn subrequest cho lượt forward này.'
            : '⚠️ Subrequest budget reached for this forward.';
        await answerCallback(env, cbId, msg, true, fetchImpl);
        return { handled: true, action: 'gr:f', ok: false, reason: 'SUBREQUEST_BUDGET_EXCEEDED' };
      }
      throw err;
    }
  }

  if (parts[0] === 'tz' && parts[1] === 'set' && parts.length >= 3) {
    // Join remaining segments with ':' so offsets like GMT+05:30 or +07:00 stay intact
    const rawTz = parts.slice(2).join(':');
    const saved = await setTimezone(db, rawTz);
    if (!saved.ok) {
      await answerCallback(env, cbId, lang === 'vi' ? 'Múi giờ không hợp lệ' : 'Invalid timezone', true, fetchImpl);
      return { handled: true, action: 'tz:set', ok: false };
    }
    const view = await renderTimezoneView(db, env, lang, {
      prefix: lang === 'vi' ? `✅ Đã đặt múi giờ: <b>${escapeHtml(saved.label)}</b>` : `✅ Timezone set to: <b>${escapeHtml(saved.label)}</b>`,
    });
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, `${saved.label}`, false, fetchImpl),
    ]);
    return { handled: true, action: 'tz:set', ok: true, timezone: saved.spec };
  }

  if (parts[0] === 'bf' && (parts[1] === 'c' || parts[1] === 'r' || parts[1] === 'rt') && parts.length >= 3) {
    const isVi = lang === 'vi';
    const jobId = parts.slice(2).join(':');
    const actionKind = parts[1];
    if (actionKind === 'c') {
      const updated = await updateBackfillJobStatus(db, jobId, 'cancelled');
      await clearBackfillRetryMeta(db, jobId);
      const view = await renderBackfillStatusView(db, env, lang);
      const toast =
        updated > 0
          ? isVi
            ? '✅ Đã hủy tác vụ'
            : '✅ Backfill → cancelled'
          : s.backfillEmpty;
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, toast, false, fetchImpl),
      ]);
      return { handled: true, action: 'bf:c', updated: updated > 0, jobId, status: 'cancelled' };
    }

    const updated = await updateBackfillJobStatus(db, jobId, 'running', { clearError: true });
    await clearBackfillRetryMeta(db, jobId);
    const jobRow = await getBackfillJobById(db, jobId);
    if (jobRow && (processBackfillJobFn || pollAccountFn)) {
      const targetRow = await resolveAccountRow(db, jobRow.account_key || jobRow.username);
      if (targetRow) {
        const targetRecipients = await getRecipientsForAccount(db, env, targetRow.accountKey);
        await answerCallback(env, cbId, isVi ? '⏳ Đang thử lại...' : '⏳ Retrying...', false, fetchImpl);
        await editMessage(
          env,
          chatId,
          messageId,
          isVi
            ? `⏳ Đang chạy lại kéo bù <b>@${escapeHtml(targetRow.username)}</b> (${jobRow.delivered_count}/${jobRow.requested_count})...`
            : `⏳ Retrying backfill <b>@${escapeHtml(targetRow.username)}</b> (${jobRow.delivered_count}/${jobRow.requested_count})...`,
          null,
          fetchImpl
        );
        const task = executeBackfillBatchAndReply({
          db,
          env,
          lang,
          chatId,
          statusMsgId: messageId,
          jobRow: { ...jobRow, status: 'running', last_error: null },
          targetRow,
          targetRecipients,
          force: Boolean(Number(jobRow.force_resend)),
          fetchImpl,
          pollAccountFn,
          processBackfillJobFn,
        });
        if (ctx?.waitUntil) ctx.waitUntil(task);
        else await task;
        return { handled: true, action: `bf:${actionKind}`, updated: updated > 0, jobId, status: 'running', executed: true };
      }
    }

    const view = await renderBackfillStatusView(db, env, lang);
    const toast =
      updated > 0
        ? isVi
          ? '✅ Đã chuyển sang running'
          : '✅ Backfill → running'
        : s.backfillEmpty;
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, toast, false, fetchImpl),
    ]);
    return { handled: true, action: `bf:${actionKind}`, updated: updated > 0, jobId, status: 'running' };
  }

  // IMPORTANT: Match pv:rs:bf:<jobId> and pv:rs:ck:<target> BEFORE generic pv:rs:<provider>
  if (parts[0] === 'pv' && parts[1] === 'rs' && (parts[2] === 'bf' || parts[2] === 'ck') && parts.length >= 4) {
    const isVi = lang === 'vi';
    const mode = parts[2];
    const target = parts.slice(3).join(':');
    await resetProviderCircuits(db, 'all');

    if (mode === 'bf') {
      await updateBackfillJobStatus(db, target, 'running', { clearError: true });
      await clearBackfillRetryMeta(db, target);
      const jobRow = await getBackfillJobById(db, target);
      if (jobRow && (processBackfillJobFn || pollAccountFn)) {
        const targetRow = await resolveAccountRow(db, jobRow.account_key || jobRow.username);
        if (targetRow) {
          const targetRecipients = await getRecipientsForAccount(db, env, targetRow.accountKey);
          await answerCallback(env, cbId, isVi ? '🔄 Đã reset CB, đang chạy lại...' : '🔄 CB reset, retrying...', false, fetchImpl);
          await editMessage(
            env,
            chatId,
            messageId,
            isVi
              ? `⏳ Đã reset CB — đang chạy lại kéo bù <b>@${escapeHtml(targetRow.username)}</b>...`
              : `⏳ CB reset — retrying backfill <b>@${escapeHtml(targetRow.username)}</b>...`,
            null,
            fetchImpl
          );
          const task = executeBackfillBatchAndReply({
            db,
            env,
            lang,
            chatId,
            statusMsgId: messageId,
            jobRow: { ...jobRow, status: 'running', last_error: null },
            targetRow,
            targetRecipients,
            force: Boolean(Number(jobRow.force_resend)),
            fetchImpl,
            pollAccountFn,
            processBackfillJobFn,
          });
          if (ctx?.waitUntil) ctx.waitUntil(task);
          else await task;
          return { handled: true, action: 'pv:rs:bf', jobId: target, reset: true, executed: true };
        }
      }
      const view = await renderBackfillStatusView(db, env, lang);
      await Promise.all([
        editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
        answerCallback(env, cbId, isVi ? '✅ Đã reset CB & tiếp tục' : '✅ CB reset & resumed', false, fetchImpl),
      ]);
      return { handled: true, action: 'pv:rs:bf', jobId: target, reset: true };
    }

    // mode === 'ck'
    await answerCallback(env, cbId, isVi ? '🔄 Đã reset CB, đang quét lại...' : '🔄 CB reset, checking...', false, fetchImpl);
    await editMessage(
      env,
      chatId,
      messageId,
      target === '_all' || target === '_failed'
        ? isVi
          ? '⏳ Đã reset CB — đang quét lại...'
          : '⏳ CB reset — checking again...'
        : isVi
          ? `⏳ Đã reset CB — đang quét lại <b>@${escapeHtml(target)}</b>...`
          : `⏳ CB reset — checking <b>@${escapeHtml(target)}</b>...`,
      null,
      fetchImpl
    );
    const onlyAccounts = target === '_failed' ? await listFailedMonitoredAccounts(db) : null;
    const task = executeCheckAndReply({
      db,
      env,
      lang,
      chatId,
      statusMsgId: messageId,
      singleUser: target !== '_all' && target !== '_failed' ? target : null,
      onlyAccounts: target === '_failed' ? onlyAccounts : null,
      retryTarget: target,
      fetchImpl,
      runPollFn,
      pollAccountFn,
    });
    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, action: 'pv:rs:ck', target, reset: true, executed: true };
  }

  if (parts[0] === 'ck' && parts[1] === 'rt' && parts.length >= 3) {
    const isVi = lang === 'vi';
    const target = parts.slice(2).join(':');
    if (target === '_failed') {
      const failedList = await listFailedMonitoredAccounts(db);
      if (!failedList.length) {
        const msg = isVi
          ? '✅ Không còn tài khoản nào đang lỗi.'
          : '✅ No failed accounts to retry.';
        await Promise.all([
          editMessage(env, chatId, messageId, msg, null, fetchImpl),
          answerCallback(env, cbId, isVi ? 'Không còn nick lỗi' : 'No failed accounts', false, fetchImpl),
        ]);
        return { handled: true, action: 'ck:rt', target: '_failed', count: 0 };
      }
      await answerCallback(env, cbId, isVi ? `⏳ Đang thử lại ${failedList.length} nick...` : `⏳ Retrying ${failedList.length} account(s)...`, false, fetchImpl);
      await editMessage(
        env,
        chatId,
        messageId,
        isVi ? `⏳ Đang quét lại ${failedList.length} tài khoản lỗi...` : `⏳ Retrying ${failedList.length} failed account(s)...`,
        null,
        fetchImpl
      );
      const task = executeCheckAndReply({
        db,
        env,
        lang,
        chatId,
        statusMsgId: messageId,
        onlyAccounts: failedList,
        retryTarget: '_failed',
        fetchImpl,
        runPollFn,
        pollAccountFn,
      });
      if (ctx?.waitUntil) ctx.waitUntil(task);
      else await task;
      return { handled: true, action: 'ck:rt', target: '_failed', count: failedList.length };
    }

    const isAll = target === '_all';
    await answerCallback(env, cbId, isVi ? '⏳ Đang quét lại...' : '⏳ Retrying check...', false, fetchImpl);
    await editMessage(
      env,
      chatId,
      messageId,
      isAll ? s.checkingAll : s.checkingOne(escapeHtml(target)),
      null,
      fetchImpl
    );
    const task = executeCheckAndReply({
      db,
      env,
      lang,
      chatId,
      statusMsgId: messageId,
      singleUser: isAll ? null : target,
      retryTarget: target,
      fetchImpl,
      runPollFn,
      pollAccountFn,
    });
    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, action: 'ck:rt', target, executed: true };
  }

  if (parts[0] === 'pv' && parts[1] === 'rs' && parts.length >= 3) {
    const target = parts[2];
    const res = await resetProviderCircuits(db, target);
    if (!res.ok) {
      await answerCallback(env, cbId, 'Invalid provider name', true, fetchImpl);
      return { handled: true, action: 'pv:rs', updated: false };
    }
    const view = await renderProvidersView(db, env, lang);
    const toast =
      lang === 'vi'
        ? `✅ Đã reset CB (${res.reset.length} nguồn)`
        : `✅ Reset circuit breaker (${res.reset.length} provider(s))`;
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, toast, false, fetchImpl),
    ]);
    return { handled: true, action: 'pv:rs', updated: true, reset: res.reset };
  }

  if (parts[0] === 'pl' && parts[1] === 'g' && parts.length >= 3) {
    const parsedSec = parseIntervalSeconds(parts[2]);
    if (!parsedSec || !parsedSec.valid) {
      await answerCallback(env, cbId, 'Invalid interval', true, fetchImpl);
      return { handled: true, action: 'pl:g', updated: false };
    }
    const applied = await applyGlobalPollInterval(db, parsedSec.seconds);
    const view = await renderPollView(db, env, lang);
    const toast = `✅ Global: ${formatInterval(applied.intervalSec)} (${applied.globalCount} global, ${applied.fixedCount} fixed, ${applied.adaptiveCount} adaptive)`;
    await Promise.all([
      editMessage(env, chatId, messageId, view.text, view.replyMarkup, fetchImpl),
      answerCallback(env, cbId, toast, false, fetchImpl),
    ]);
    return { handled: true, action: 'pl:g', updated: true, ...applied };
  }

  if (parts[0] === 'ac' && parts[1] === 'add' && parts.length >= 3) {
    const target = sanitizeUsernameInput(parts[2]);
    if (!/^[A-Za-z0-9_]{1,15}$/.test(target)) {
      await answerCallback(env, cbId, s.invalidUser(target), true, fetchImpl);
      return { handled: true, action: 'ac:add', added: false };
    }
    const res = await addTargetAccount(db, env, target, {});
    const listText = (await getEffectiveAccounts(db, env)).map((u) => `@${escapeHtml(u)}`).join(', ') || s.empty;
    const note = res.added
      ? s.addedUnverified(escapeHtml(target), 'forced')
      : res.reason === 'duplicate_id'
        ? s.duplicateId(escapeHtml(target), escapeHtml(res.existingUsername))
        : s.alreadyInList(escapeHtml(target));
    const routingMarkup = { inline_keyboard: [[{ text: s.btnOpenRouting, callback_data: 'rt:ls' }]] };
    await Promise.all([
      editMessage(env, chatId, messageId, `${note}\n\n${s.currentList(listText)}`, routingMarkup, fetchImpl),
      answerCallback(env, cbId, res.added ? s.toastForceAdded(target) : s.alreadyInList(target), false, fetchImpl),
    ]);
    return { handled: true, action: 'ac:add', added: res.added, username: target };
  }

  await answerCallback(env, cbId, '', false, fetchImpl);
  return { handled: false };
}

export async function handleTelegramUpdate(
  update,
  env,
  { ctx = null, fetchImpl = fetch, runPollFn, pollAccountFn, processBackfillJobFn = null } = {}
) {
  if (update?.callback_query) {
    return handleCallbackQuery(update.callback_query, env, {
      ctx,
      fetchImpl,
      runPollFn,
      pollAccountFn,
      processBackfillJobFn,
    });
  }

  const message = update?.message;
  if (!message?.chat?.id) {
    return { handled: false };
  }

  const envLang = normalizeLanguage(env?.BOT_LANGUAGE) || 'en';
  const envStrings = getBotStrings(envLang);

  // Forwarded post from a Channel/Group in private chat -> reply with its Chat ID (+ quick-add button for Admin)
  const fwdChat = message.forward_origin?.chat || message.forward_from_chat;
  if (fwdChat?.id && !String(message.text || '').trim().startsWith('/')) {
    if (message.chat.type === 'private' || isAuthorizedMessage(message, env)) {
      const isAdmin = isAuthorizedMessage(message, env);
      let activeStrings = envStrings;
      if (isAdmin && env?.STATE_DB) {
        try {
          const db = await initStorage(env);
          const dbLang = await getEffectiveLanguage(db, env);
          activeStrings = getBotStrings(dbLang);
        } catch {
          activeStrings = envStrings;
        }
      }
      const title = escapeHtml(fwdChat.title || fwdChat.username || 'Channel');
      const chatType = escapeHtml(fwdChat.type || 'channel');
      const markup = isAdmin
        ? {
            inline_keyboard: [[{ text: activeStrings.btnAddThisChat, callback_data: `ch:add:${fwdChat.id}` }]],
          }
        : null;
      await replyText(
        env,
        message.chat.id,
        activeStrings.forwardedChatReply(title, escapeHtml(fwdChat.id), chatType),
        fetchImpl,
        markup
      );
      return { handled: true, command: 'forwarded_id' };
    }
    return { handled: false, unauthorized: true };
  }

  if (!message.text) {
    return { handled: false };
  }

  const parsed = parseCommand(message.text);
  const autoGrabLink =
    !parsed && message.chat.type === 'private' && isAuthorizedMessage(message, env)
      ? extractXStatusLink(message.text)
      : null;
  if (!parsed && !autoGrabLink) return { handled: false };

  const chatId = message.chat.id;
  const fromId = message.from?.id;
  const cmd = parsed ? parsed.cmd : 'grab';
  const args = parsed ? parsed.args : [autoGrabLink.url];

  if (cmd === 'id') {
    if (message.chat.type === 'private' || isAuthorizedMessage(message, env)) {
      await replyText(env, chatId, envStrings.idReply(escapeHtml(fromId), escapeHtml(chatId)), fetchImpl);
      return { handled: true, command: 'id' };
    }
    return { handled: false, unauthorized: true };
  }

  if (parseAdminIds(env?.ADMIN_USER_ID).size === 0) {
    if (message.chat.type === 'private') {
      await replyText(env, chatId, envStrings.adminNotConfigured, fetchImpl);
    }
    return { handled: false, unauthorized: true, reason: 'admin_not_configured' };
  }

  if (!isAuthorizedMessage(message, env)) {
    return { handled: false, unauthorized: true };
  }

  const db = await initStorage(env);
  const lang = await getEffectiveLanguage(db, env);
  const s = getBotStrings(lang);

  if (cmd === 'start' || cmd === 'help') {
    await replyText(env, chatId, formatHelp(lang, getMaxRecipients(env)), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'list' || cmd === 'accounts') {
    await replyText(env, chatId, await formatAccountsList(db, env, lang), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'add') {
    const force = args.includes('--force') || args.includes('-f');
    const rawInputs = args.filter((a) => a !== '--force' && a !== '-f').map((a) => a.trim()).filter(Boolean);
    if (!rawInputs.length) {
      await replyText(env, chatId, s.addUsage, fetchImpl);
      return { handled: true, command: cmd };
    }

    const baseUrls = [...getFxBaseUrls(env), ...getFxMirrorUrls(env)];
    const notes = [];
    const rejectedUsers = [];
    const logger = createLogger({
      env,
      runId: `bot_add_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      db,
    });

    for (const input of rawInputs) {
      const stripped = sanitizeUsernameInput(input);

      if (!/^[A-Za-z0-9_]{1,15}$/.test(stripped)) {
        notes.push(s.invalidUser(escapeHtml(input)));
        continue;
      }

      const lookup = await lookupProfileDetailed(stripped, {
        baseUrls,
        fetchImpl,
        maxAttempts: force ? 1 : 2,
        timeoutMs: force ? 3000 : 7000,
        baseDelayMs: force ? 0 : 300,
      });

      if (lookup.status === 'not_found' || lookup.status === 'suspended' || lookup.status === 'error') {
        try {
          await logger.recordError({
            component: 'bot',
            accountKey: stripped.toLowerCase(),
            errorCode: lookup.errorCode || lookup.status,
            reason: redactSecrets(lookup.message || `Profile lookup ${lookup.status} for @${stripped}`, env).slice(0, 500),
          });
        } catch {
          // Never let error logging break /add
        }
      }

      if ((lookup.status === 'not_found' || lookup.status === 'suspended') && !force) {
        notes.push(s.rejectedMissing(escapeHtml(stripped), escapeHtml(lookup.errorCode || lookup.status)));
        rejectedUsers.push(stripped);
        continue;
      }

      const canonical = lookup.user?.screen_name ? String(lookup.user.screen_name) : stripped;
      const xUserId = lookup.user?.id ? String(lookup.user.id) : null;
      const res = await addTargetAccount(db, env, canonical, { xUserId });
      if (res.added) {
        if (lookup.status === 'ok') {
          notes.push(s.addedVerified(escapeHtml(canonical)));
        } else {
          notes.push(s.addedUnverified(escapeHtml(canonical), escapeHtml(lookup.errorCode || lookup.status)));
        }
      } else if (res.reason === 'duplicate_id') {
        notes.push(s.duplicateId(escapeHtml(canonical), escapeHtml(res.existingUsername)));
      } else {
        notes.push(s.alreadyInList(escapeHtml(canonical)));
      }
    }

    const listText = (await getEffectiveAccounts(db, env)).map((u) => `@${escapeHtml(u)}`).join(', ') || s.empty;
    const replyMarkup = rejectedUsers.length
      ? {
          inline_keyboard: rejectedUsers.slice(0, 5).map((u) => [
            { text: s.btnForceAdd(u), callback_data: `ac:add:${u}` },
          ]),
        }
      : null;
    await replyText(env, chatId, `${notes.join('\n')}\n\n${s.currentList(listText)}`, fetchImpl, replyMarkup);
    return { handled: true, command: cmd };
  }

  if (cmd === 'remove' || cmd === 'del' || cmd === 'rm') {
    const targets = args.map((a) => a.trim().replace(/^@+/, '')).filter(Boolean);
    if (!targets.length) {
      await replyText(env, chatId, s.removeUsage, fetchImpl);
      return { handled: true, command: cmd };
    }

    const notes = [];
    for (const user of targets) {
      const res = await removeTargetAccount(db, env, user);
      if (res.removed) {
        notes.push(s.removedUser(escapeHtml(user)));
      } else {
        notes.push(s.notInList(escapeHtml(user)));
      }
    }

    const listText = (await getEffectiveAccounts(db, env)).map((u) => `@${escapeHtml(u)}`).join(', ') || s.empty;
    await replyText(env, chatId, `${notes.join('\n')}\n\n${s.currentList(listText)}`, fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'pause') {
    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.pauseUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const res = await setAccountStatus(db, target, 'paused', { nextPollAt: null });
    await replyText(env, chatId, res.updated ? s.pausedOk(escapeHtml(res.username)) : s.accountNotFound(escapeHtml(target)), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'resume') {
    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.resumeUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const res = await setAccountStatus(db, target, 'active', { resetErrors: true });
    await replyText(env, chatId, res.updated ? s.resumedOk(escapeHtml(res.username)) : s.accountNotFound(escapeHtml(target)), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'account') {
    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.accountUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const row = await getAccountRow(db, target);
    if (!row) {
      await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
      return { handled: true, command: cmd };
    }
    const icon = STATUS_ICON[row.status] || '🟢';
    const effSensitive = await getEffectiveSensitiveMode(db, env, row);
    const sensitiveTag = row.sensitiveMode ? `${effSensitive.toUpperCase()} (override)` : `${effSensitive.toUpperCase()} (inherit)`;
    const adaptiveBounds = getAdaptiveBounds(env);
    const pollLabel =
      row.pollMode === 'fixed'
        ? `FIXED (${formatInterval(row.pollIntervalSec || 300)})`
        : row.pollMode === 'adaptive'
          ? (() => {
              const tier = getAdaptiveTierInfo(row.adaptiveIntervalSec, adaptiveBounds);
              return `ADAPTIVE (${tier.label} · ${formatInterval(tier.intervalSec)}, streak: ${row.emptyPollsStreak || 0})`;
            })()
          : 'GLOBAL';
    const lines = [
      `${icon} <b>@${escapeHtml(row.username)}</b> (${escapeHtml(row.status)})`,
      s.accMonitored(row.isMonitored),
      s.accXId(escapeHtml(row.x_user_id || '-')),
      s.accAliases(row.aliases.length ? row.aliases.map((a) => `@${escapeHtml(a)}`).join(', ') : s.none),
      s.accSent(Number(row.sent_count) || 0),
      s.accLastTweet(escapeHtml(row.last_tweet_id || '-')),
      s.accErrors(Number(row.consecutive_errors) || 0, Number(row.consecutive_404) || 0),
      s.accSensitive(sensitiveTag),
      `• Poll: <b>${pollLabel}</b>`,
    ];
    const tzSpec = await getEffectiveTimezone(db, env, lang);
    if (row.nextScheduledPollAt) {
      lines.push(`• Next scheduled: <code>${escapeHtml(formatLocalTime(row.nextScheduledPollAt, tzSpec, { includeDate: true }))}</code>`);
    }
    if (row.last_error_code || row.last_error) {
      lines.push(`• Last error: <code>${escapeHtml(row.last_error_code || '')}</code> ${escapeHtml(redactSecrets(row.last_error || '', env))}`);
    }
    if (row.next_poll_at) {
      lines.push(`• Next poll: <code>${escapeHtml(formatLocalTime(row.next_poll_at, tzSpec, { includeDate: true }))}</code>`);
    }
    const { byAccount } = await getRecipientCountsByAccount(db, env);
    const subscribedChats = byAccount[normUser(row.account_key)] || [];
    const routeText = subscribedChats.length
      ? subscribedChats
          .map((c) => `${chatTypeIcon(c.chatType)} ${escapeHtml(formatChatLabel(c))}`)
          .join(', ')
      : s.none;
    lines.push(s.routingLabel(routeText));
    await replyText(env, chatId, lines.join('\n'), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'doc') {
    const arg = (args[0] || '').toLowerCase();
    if (arg === 'on' || arg === 'true' || arg === '1') {
      await setSendAsDocument(db, true);
      await replyText(env, chatId, s.docOn, fetchImpl);
    } else if (arg === 'off' || arg === 'false' || arg === '0') {
      await setSendAsDocument(db, false);
      await replyText(env, chatId, s.docOff, fetchImpl);
    } else {
      const current = await getEffectiveSendAsDocument(db, env);
      await replyText(env, chatId, s.docStatus(current), fetchImpl);
    }
    return { handled: true, command: cmd };
  }

  if (cmd === 'language' || cmd === 'lang') {
    if (!args.length) {
      await replyText(env, chatId, s.langStatus(lang.toUpperCase()), fetchImpl);
      return { handled: true, command: cmd };
    }

    const chosen = normalizeLanguage(args[0]);
    if (!chosen) {
      await replyText(env, chatId, s.langUnsupported, fetchImpl);
      return { handled: true, command: cmd };
    }

    await setLanguage(db, chosen);
    await replyText(env, chatId, chosen === 'vi' ? s.langSetVi : s.langSetEn, fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'tz' || cmd === 'timezone') {
    const isVi = lang === 'vi';
    if (!args.length) {
      const view = await renderTimezoneView(db, env, lang);
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'tz', timezone: view.tzSpec };
    }
    const saved = await setTimezone(db, args.join(' '));
    if (!saved.ok) {
      const errMsg = isVi
        ? '❌ Múi giờ không hợp lệ. Ví dụ hợp lệ: <code>Asia/Ho_Chi_Minh</code>, <code>+7</code>, <code>GMT+05:30</code>, <code>UTC</code>.'
        : '❌ Invalid timezone. Examples: <code>Asia/Ho_Chi_Minh</code>, <code>+7</code>, <code>GMT+05:30</code>, <code>UTC</code>.';
      await replyText(env, chatId, errMsg, fetchImpl);
      return { handled: true, command: 'tz', ok: false };
    }
    const view = await renderTimezoneView(db, env, lang, {
      prefix: isVi ? `✅ Đã đặt múi giờ: <b>${escapeHtml(saved.label)}</b>` : `✅ Timezone set to: <b>${escapeHtml(saved.label)}</b>`,
    });
    await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
    return { handled: true, command: 'tz', ok: true, timezone: saved.spec };
  }

  if (cmd === 'route' || cmd === 'channels' || cmd === 'listchat' || cmd === 'listchats' || cmd === 'chats') {
    const view = await renderChannelListView(db, env, lang, { hydrate: true, fetchImpl });
    await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
    return { handled: true, command: cmd };
  }

  if (cmd === 'poll') {
    const sub = String(args[0] || '').trim().toLowerCase();
    const isVi = lang === 'vi';

    if (!sub) {
      const view = await renderPollView(db, env, lang);
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'poll' };
    }

    if (sub === 'set') {
      const parsedIv = parseIntervalSeconds(args[1]);
      if (!parsedIv || !parsedIv.valid) {
        const msg = isVi
          ? '❌ Chu kỳ không hợp lệ. Dùng <code>60s..86400s</code> (vd: <code>/poll set 5m</code>, <code>15m</code>, <code>1h</code>).'
          : '❌ Invalid interval. Use <code>60s..86400s</code> (e.g., <code>/poll set 5m</code>, <code>15m</code>, <code>1h</code>).';
        await replyText(env, chatId, msg, fetchImpl);
        return { handled: true, command: 'poll', updated: false };
      }
      const applied = await applyGlobalPollInterval(db, parsedIv.seconds);
      const view = await renderPollView(db, env, lang);
      const prefix = isVi
        ? `✅ Đã đặt Global interval = <b>${formatInterval(applied.intervalSec)}</b> (rải đều ${applied.globalCount} global; giữ nguyên ${applied.fixedCount} fixed, ${applied.adaptiveCount} adaptive).\n\n`
        : `✅ Global interval set to <b>${formatInterval(applied.intervalSec)}</b> (staggered ${applied.globalCount} global; kept ${applied.fixedCount} fixed, ${applied.adaptiveCount} adaptive unchanged).\n\n`;
      await replyText(env, chatId, prefix + view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'poll', updated: true, ...applied };
    }

    if (sub === 'all') {
      const modeArg = String(args[1] || '').trim().toLowerCase();
      if (modeArg !== 'adaptive' && modeArg !== 'global') {
        await replyText(
          env,
          chatId,
          isVi
            ? 'Cách dùng: <code>/poll all adaptive</code> hoặc <code>/poll all global</code> (luôn giữ nguyên tài khoản fixed).'
            : 'Usage: <code>/poll all adaptive</code> or <code>/poll all global</code> (always preserves fixed accounts).',
          fetchImpl
        );
        return { handled: true, command: 'poll_all', updated: false };
      }
      const [globalIv, bounds] = [await getGlobalPollIntervalSec(db, env), getAdaptiveBounds(env)];
      const applied = await setAllNonFixedPollMode(db, modeArg, {
        globalIntervalSec: globalIv,
        initialAdaptiveIntervalSec: bounds.minSec,
      });
      const view = await renderPollView(db, env, lang);
      const prefix = isVi
        ? `✅ Đã chuyển <b>${applied.updatedCount}</b> tài khoản sang <b>${modeArg.toUpperCase()}</b> (giữ nguyên ${applied.fixedCount} tài khoản fixed).\n\n`
        : `✅ Switched <b>${applied.updatedCount}</b> account(s) to <b>${modeArg.toUpperCase()}</b> (preserved ${applied.fixedCount} fixed account(s)).\n\n`;
      await replyText(env, chatId, prefix + view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'poll_all', updated: true, ...applied };
    }

    if (sub === 'budget' || sub === 'sim' || sub === 'calc') {
      let simSec = null;
      if (args[1]) {
        const parsedIv = parseIntervalSeconds(args[1]);
        if (!parsedIv || !parsedIv.valid) {
          await replyText(
            env,
            chatId,
            isVi ? '❌ Chu kỳ mô phỏng không hợp lệ (vd: <code>/poll budget 10m</code>).' : '❌ Invalid simulation interval (e.g., <code>/poll budget 10m</code>).',
            fetchImpl
          );
          return { handled: true, command: 'poll_budget' };
        }
        simSec = parsedIv.seconds;
      }
      const view = await renderPollView(db, env, lang, { simulateSec: simSec });
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'poll_budget' };
    }

    if (sub === 'stats') {
      const arg1 = String(args[1] || '').trim();
      const arg1Lower = arg1.toLowerCase();
      const isRangeArg = !arg1 || arg1Lower === '7d' || arg1Lower === '30d';
      const adaptiveBounds = getAdaptiveBounds(env);

      if (!isRangeArg) {
        const target = arg1.replace(/^@+/, '');
        const row = await resolveAccountRow(db, target);
        if (!row) {
          await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
          return { handled: true, command: 'poll_stats', found: false };
        }
        const [d7, d30] = await Promise.all([
          getAccountDailyStats(db, row.accountKey, 7),
          getAccountDailyStats(db, row.accountKey, 30),
        ]);
        const tier = getAdaptiveTierInfo(row.adaptiveIntervalSec, adaptiveBounds);
        const modeDesc =
          row.pollMode === 'fixed'
            ? `FIXED (${formatInterval(row.pollIntervalSec || 300)})`
            : row.pollMode === 'adaptive'
              ? `ADAPTIVE (${tier.label} · ${formatInterval(tier.intervalSec)}, streak: ${row.emptyPollsStreak || 0})`
              : 'GLOBAL';
        const fmtRate = (r) => (r === null ? '—' : `${r}%`);
        const lines = [
          isVi
            ? `<b>📊 Thống kê @${escapeHtml(row.username)}</b>`
            : `<b>📊 Stats for @${escapeHtml(row.username)}</b>`,
          `• Mode: <b>${modeDesc}</b>`,
          `• Last new tweet: <code>${escapeHtml(row.lastNewTweetAt || '-')}</code>`,
          '',
          `<b>7d</b> (${d7.cutoffDayUtc}→UTC): polls=${d7.pollsCount} · empty=${d7.emptyPolls} · hit=${fmtRate(d7.hitRatePct)} · tweets=${d7.newTweets} · media=${d7.mediaDelivered} · err=${d7.errorsCount}`,
          `<b>30d</b> (${d30.cutoffDayUtc}→UTC): polls=${d30.pollsCount} · empty=${d30.emptyPolls} · hit=${fmtRate(d30.hitRatePct)} · tweets=${d30.newTweets} · media=${d30.mediaDelivered} · err=${d30.errorsCount}`,
        ];
        await replyText(env, chatId, lines.join('\n'), fetchImpl);
        return { handled: true, command: 'poll_stats', accountKey: row.accountKey, d7, d30 };
      }

      const days = arg1Lower === '30d' ? 30 : 7;
      const [s24, s7d, dailySummary, accounts, globalIntervalSec, recipients] = await Promise.all([
        getPollRunStats(db, 24),
        getPollRunStats(db, 168),
        getAccountDailyStatsSummary(db, days),
        listMonitoredAccountsForPolling(db, env),
        getGlobalPollIntervalSec(db, env),
        getEffectiveRecipients(db, env),
      ]);
      const budget = calculateResourceBudget({
        accounts,
        globalIntervalSec,
        cronTickMinutes: getCronTickMinutes(env),
        activeChats: recipients.length || 1,
        avgSubreqPerAccount: s7d.avgSubreqPerAccount,
        adaptiveMinSec: adaptiveBounds.minSec,
        adaptiveMaxSec: adaptiveBounds.maxSec,
      });
      const fmtRate = (r) => (r === null ? '—' : `${r}%`);
      const t = dailySummary.totals;
      const lines = [
        isVi ? `<b>📊 Thống kê Polling (${days}d)</b>` : `<b>📊 Polling Stats (${days}d)</b>`,
        `• Accounts: <b>${budget.accountCount}</b> (global: ${budget.globalCount}, fixed: ${budget.fixedCount}, adaptive: ${budget.adaptiveCount})`,
        '',
        `<b>Actual (poll_runs)</b>`,
        `• 24h: runs=${s24.runsCount} · fetched=${s24.totalFetched} · delivered=${s24.totalDelivered} · failed=${s24.totalFailed} · deferred=${s24.totalDeferred} · avg subreq=${s24.avgSubrequests}`,
        `• 7d: runs=${s7d.runsCount} · fetched=${s7d.totalFetched} · delivered=${s7d.totalDelivered} · failed=${s7d.totalFailed} · avg subreq/acc=${s7d.avgSubreqPerAccount}`,
        '',
        `<b>Actual (accounts ${days}d, UTC)</b>: polls=${t.pollsCount} · empty=${t.emptyPolls} · hit=${fmtRate(t.hitRatePct)} · tweets=${t.newTweets} · media=${t.mediaDelivered} · err=${t.errorsCount}`,
        isVi
          ? `<b>Ước tính tiết kiệm</b> so với tất cả @ ${formatInterval(globalIntervalSec)}: <b>${budget.estSavedPollsPct}%</b> (${budget.pollsPerDay}/${budget.baselinePollsPerDay} polls/day)`
          : `<b>Estimated savings</b> vs all @ ${formatInterval(globalIntervalSec)}: <b>${budget.estSavedPollsPct}%</b> (${budget.pollsPerDay}/${budget.baselinePollsPerDay} polls/day)`,
      ];
      if (dailySummary.topActive.length) {
        lines.push(
          '',
          isVi ? '<b>🔥 Top sôi nổi:</b>' : '<b>🔥 Top active:</b>',
          ...dailySummary.topActive.map(
            (a) => `• @${escapeHtml(a.username)}: ${a.newTweets} tweets · ${a.mediaDelivered} media · hit ${fmtRate(a.hitRatePct)}`
          )
        );
      }
      if (dailySummary.quietest.length) {
        lines.push(
          '',
          isVi ? '<b>🌙 Ít hoạt động nhất:</b>' : '<b>🌙 Quietest:</b>',
          ...dailySummary.quietest.map(
            (a) => `• @${escapeHtml(a.username)}: ${a.newTweets} tweets · ${a.emptyPolls}/${a.pollsCount} empty`
          )
        );
      }
      await replyText(env, chatId, lines.join('\n'), fetchImpl);
      return { handled: true, command: 'poll_stats', days, summary: dailySummary, budget };
    }

    // Per-account mode: /poll @user fixed <interval> | adaptive | global
    const target = sub.replace(/^@+/, '');
    const modeArg = String(args[1] || '').trim().toLowerCase();
    if (modeArg === 'global' || modeArg === 'fixed' || modeArg === 'adaptive') {
      let intervalSec = null;
      const adaptiveBounds = getAdaptiveBounds(env);
      if (modeArg === 'fixed') {
        const parsedIv = parseIntervalSeconds(args[2]);
        if (!parsedIv || !parsedIv.valid) {
          await replyText(
            env,
            chatId,
            isVi ? 'Cách dùng: <code>/poll @user fixed 5m</code> (60s..86400s)' : 'Usage: <code>/poll @user fixed 5m</code> (60s..86400s)',
            fetchImpl
          );
          return { handled: true, command: 'poll', updated: false };
        }
        intervalSec = parsedIv.seconds;
      }
      const res = await setAccountPollMode(db, target, {
        mode: modeArg,
        intervalSec,
        initialAdaptiveIntervalSec: adaptiveBounds.minSec,
      });
      if (!res.updated) {
        await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
        return { handled: true, command: 'poll', updated: false };
      }
      const confirm =
        modeArg === 'fixed'
          ? isVi
            ? `✅ Đã đặt <b>@${escapeHtml(res.username)}</b> sang chế độ <b>FIXED (${formatInterval(res.pollIntervalSec)})</b> — không bị ảnh hưởng khi đổi Global.`
            : `✅ Set <b>@${escapeHtml(res.username)}</b> to <b>FIXED (${formatInterval(res.pollIntervalSec)})</b> — isolated from Global changes.`
          : modeArg === 'adaptive'
            ? isVi
              ? `✅ Đã bật <b>ADAPTIVE (${formatInterval(adaptiveBounds.minSec)}–${formatInterval(adaptiveBounds.maxSec)})</b> cho <b>@${escapeHtml(res.username)}</b> — khởi tạo ở ${formatInterval(adaptiveBounds.minSec)}, không bị ảnh hưởng khi đổi Global.`
              : `✅ Enabled <b>ADAPTIVE (${formatInterval(adaptiveBounds.minSec)}–${formatInterval(adaptiveBounds.maxSec)})</b> for <b>@${escapeHtml(res.username)}</b> — starts at ${formatInterval(adaptiveBounds.minSec)}, isolated from Global changes.`
            : isVi
              ? `✅ Đã chuyển <b>@${escapeHtml(res.username)}</b> về chế độ <b>GLOBAL</b>.`
              : `✅ Switched <b>@${escapeHtml(res.username)}</b> back to <b>GLOBAL</b> mode.`;
      await replyText(env, chatId, confirm, fetchImpl);
      return { handled: true, command: 'poll', updated: true, ...res };
    }

    await replyText(
      env,
      chatId,
      isVi
        ? 'Cách dùng:\n• <code>/poll</code>\n• <code>/poll set 10m</code>\n• <code>/poll @user adaptive</code>\n• <code>/poll @user fixed 5m</code>\n• <code>/poll @user global</code>\n• <code>/poll all adaptive|global</code>\n• <code>/poll budget [15m]</code>\n• <code>/poll stats [7d|30d|@user]</code>'
        : 'Usage:\n• <code>/poll</code>\n• <code>/poll set 10m</code>\n• <code>/poll @user adaptive</code>\n• <code>/poll @user fixed 5m</code>\n• <code>/poll @user global</code>\n• <code>/poll all adaptive|global</code>\n• <code>/poll budget [15m]</code>\n• <code>/poll stats [7d|30d|@user]</code>',
      fetchImpl
    );
    return { handled: true, command: 'poll' };
  }

  if (cmd === 'video') {
    const isVi = lang === 'vi';
    const sub = String(args[0] || '').trim().toLowerCase();
    const renderStatus = async (prefix = '') => {
      const cfg = await getEffectiveVideoConfig(db, env);
      const pubUrl = await getEffectiveWorkerPublicUrl(db, env);
      const dlTag = pubUrl && env?.TRIGGER_KEY ? 'ON' : 'OFF (run /setup-webhook)';
      const lines = [
        prefix + (isVi ? '<b>🎬 Cấu hình Video Upload (v0.9.0)</b>' : '<b>🎬 Video Upload Settings (v0.9.0)</b>'),
        `• Mode: <b>${cfg.mode.toUpperCase()}</b> (best / eco / off)`,
        `• Max streaming upload: <b>${cfg.maxUploadMb} MB</b> (20..45 MB)`,
        `• Large uploads/cron: <b>${cfg.maxLargeUploadsPerRun}</b>`,
        `• Download button (<code>/dl</code>): <b>${dlTag}</b>`,
        '',
        isVi
          ? '<i>Cách dùng: /video mode best|eco|off · /video max 20-45</i>'
          : '<i>Usage: /video mode best|eco|off · /video max 20-45</i>',
      ];
      return lines.join('\n');
    };

    if (!sub) {
      await replyText(env, chatId, await renderStatus(), fetchImpl);
      return { handled: true, command: 'video' };
    }
    if (sub === 'mode') {
      const chosen = normalizeVideoUploadMode(args[1]);
      if (!chosen) {
        await replyText(env, chatId, 'Usage: <code>/video mode best|eco|off</code>', fetchImpl);
        return { handled: true, command: 'video', updated: false };
      }
      await setVideoUploadMode(db, chosen);
      await replyText(
        env,
        chatId,
        await renderStatus(`✅ Mode → <b>${chosen.toUpperCase()}</b>\n\n`),
        fetchImpl
      );
      return { handled: true, command: 'video', updated: true, mode: chosen };
    }
    if (sub === 'max') {
      const saved = await setVideoMaxUploadMb(db, args[1]);
      if (!saved) {
        await replyText(env, chatId, 'Usage: <code>/video max 20-45</code>', fetchImpl);
        return { handled: true, command: 'video', updated: false };
      }
      await replyText(
        env,
        chatId,
        await renderStatus(`✅ Max upload → <b>${saved} MB</b>\n\n`),
        fetchImpl
      );
      return { handled: true, command: 'video', updated: true, maxUploadMb: saved };
    }
    await replyText(env, chatId, await renderStatus(), fetchImpl);
    return { handled: true, command: 'video' };
  }

  if (cmd === 'sensitive' || cmd === 'spoiler') {
    if (!args.length) {
      const globalMode = await getEffectiveSensitiveMode(db, env);
      const overrides = await listAccountSensitiveOverrides(db);
      const lines = [s.sensitiveHeader(globalMode)];
      if (overrides.length) {
        lines.push('', ...overrides.map((o) => `• @${escapeHtml(o.username)}: <b>${o.sensitiveMode.toUpperCase()}</b>`));
      }
      lines.push('', s.sensitiveHelp);
      await replyText(env, chatId, lines.join('\n'), fetchImpl);
      return { handled: true, command: 'sensitive' };
    }

    const firstArg = String(args[0] || '').trim();
    const globalCandidate = normalizeSensitiveMode(firstArg);
    if (globalCandidate && args.length === 1) {
      await setGlobalSensitiveMode(db, globalCandidate);
      await replyText(env, chatId, s.sensitiveSetGlobal(globalCandidate), fetchImpl);
      return { handled: true, command: 'sensitive', mode: globalCandidate };
    }

    const target = firstArg.replace(/^@+/, '');
    if (args.length === 1) {
      const row = await resolveAccountRow(db, target);
      if (!row) {
        await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
        return { handled: true, command: 'sensitive' };
      }
      const eff = await getEffectiveSensitiveMode(db, env, row);
      const tag = row.sensitiveMode ? `${eff.toUpperCase()} (override)` : `${eff.toUpperCase()} (inherit)`;
      await replyText(env, chatId, `🔞 <b>@${escapeHtml(row.username)}</b>: <b>${tag}</b>\n${s.sensitiveHelp}`, fetchImpl);
      return { handled: true, command: 'sensitive' };
    }

    const modeArg = String(args[1] || '').trim().toLowerCase();
    const res =
      modeArg === 'inherit' || modeArg === 'default' || modeArg === 'reset'
        ? await setAccountSensitiveMode(db, target, 'inherit')
        : await setAccountSensitiveMode(db, target, modeArg);
    if (res.invalid) {
      await replyText(env, chatId, s.sensitiveInvalid, fetchImpl);
    } else if (!res.updated) {
      await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
    } else {
      await replyText(env, chatId, s.sensitiveSetAccount(escapeHtml(res.username), res.sensitiveMode), fetchImpl);
    }
    return { handled: true, command: 'sensitive' };
  }

  if (cmd === 'providers') {
    const sub = String(args[0] || '').trim().toLowerCase();
    if (sub === 'shadow') {
      const targetUser = String(args[1] || '').trim().replace(/^@+/, '');
      const shadowArg = args[2] ? String(args[2]).trim().toLowerCase() : null;
      if (!targetUser || !/^[A-Za-z0-9_]{1,15}$/.test(targetUser)) {
        await replyText(
          env,
          chatId,
          lang === 'vi'
            ? 'Cách dùng: <code>/providers shadow @user [fxembed_mirror|syndication_tl|rss]</code>'
            : 'Usage: <code>/providers shadow @user [fxembed_mirror|syndication_tl|rss]</code>',
          fetchImpl
        );
        return { handled: true, command: 'providers_shadow', ok: false };
      }

      const diff = await runProviderShadowDiff(targetUser, db, env, {
        shadowProvider: shadowArg,
        fetchImpl,
      });
      const fmtSide = (side) =>
        side.ok
          ? `OK (${side.count} tweets, ${side.latencyMs}ms)`
          : `ERR ${escapeHtml(side.errorCode || 'ERR')} (${escapeHtml(String(side.error || '').slice(0, 80))})`;
      const fmtIds = (ids) => (ids.length ? ids.slice(0, 5).map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') + (ids.length > 5 ? ` (+${ids.length - 5})` : '') : '-');

      const lines = [
        `<b>🔍 Shadow Diff: @${escapeHtml(diff.username)}</b> <i>(dry-run)</i>`,
        `• Primary (<b>${escapeHtml(diff.primary.provider)}</b>): ${fmtSide(diff.primary)}`,
        `• Shadow (<b>${escapeHtml(diff.shadow.provider)}</b>): ${fmtSide(diff.shadow)}`,
        `• Matched: <b>${diff.matchedCount}</b>`,
        `• Only in Primary: ${fmtIds(diff.missingInShadow)}`,
        `• Only in Shadow: ${fmtIds(diff.missingInPrimary)}`,
      ];
      await replyText(env, chatId, lines.join('\n'), fetchImpl);
      return { handled: true, command: 'providers_shadow', ok: true, diff };
    }

    if (sub === 'reset') {
      const target = String(args[1] || 'all').trim().toLowerCase();
      const res = await resetProviderCircuits(db, target);
      if (!res.ok) {
        const validList = res.validNames.map((n) => `<code>${escapeHtml(n)}</code>`).join(', ');
        await replyText(
          env,
          chatId,
          lang === 'vi'
            ? `❌ Nguồn không hợp lệ: <code>${escapeHtml(target)}</code>\nHợp lệ: <code>all</code>, ${validList}`
            : `❌ Unknown provider: <code>${escapeHtml(target)}</code>\nValid: <code>all</code>, ${validList}`,
          fetchImpl
        );
        return { handled: true, command: 'providers_reset', ok: false };
      }
      const prefix =
        lang === 'vi'
          ? `✅ Đã reset Circuit Breaker cho: <b>${escapeHtml(target === 'all' ? 'tất cả nguồn' : res.reset.join(', '))}</b>`
          : `✅ Reset Circuit Breaker for: <b>${escapeHtml(target === 'all' ? 'all providers' : res.reset.join(', '))}</b>`;
      const view = await renderProvidersView(db, env, lang, { prefix });
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'providers_reset', ok: true, reset: res.reset };
    }

    const view = await renderProvidersView(db, env, lang);
    await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
    return { handled: true, command: 'providers' };
  }

  if (cmd === 'chatmedia') {
    const isVi = lang === 'vi';
    if (!args.length) {
      const view = await renderChatMediaOverview(db, env, lang);
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'chatmedia' };
    }
    const target = String(args[0] || '').trim();
    const val = String(args.slice(1).join(',') || '').trim().toLowerCase();
    if (target.toLowerCase() === 'default') {
      if (!val) {
        const g = await getDefaultMediaTypes(db, env);
        await replyText(
          env,
          chatId,
          `<code>${escapeHtml(VALID_CONTENT_TYPES.filter((t) => g.has(t)).join(','))}</code>`,
          fetchImpl
        );
        return { handled: true, command: 'chatmedia' };
      }
      const saved = await setDefaultMediaTypes(db, val);
      if (!saved.updated) {
        await replyText(
          env,
          chatId,
          isVi
            ? `❌ Giá trị không hợp lệ. Chọn từ: <code>${VALID_CONTENT_TYPES.join(',')}</code>`
            : `❌ Invalid media types. Allowed: <code>${VALID_CONTENT_TYPES.join(',')}</code>`,
          fetchImpl
        );
        return { handled: true, command: 'chatmedia', ok: false };
      }
      await replyText(
        env,
        chatId,
        isVi
          ? `✅ Mặc định toàn cục: <code>${escapeHtml(saved.csv)}</code>`
          : `✅ Global default updated: <code>${escapeHtml(saved.csv)}</code>`,
        fetchImpl
      );
      return { handled: true, command: 'chatmedia', ok: true, defaultMediaTypes: saved.csv };
    }

    if (!val) {
      const view = await renderChannelMediaTypesView(db, env, target, null, lang);
      if (!view) {
        await replyText(env, chatId, s.toastChatNotFound, fetchImpl);
        return { handled: true, command: 'chatmedia', ok: false };
      }
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'chatmedia', ok: true };
    }

    const res = await setChatAllowedMediaTypes(db, env, target, val === 'inherit' || val === 'default' ? null : val);
    if (!res.updated) {
      const msg =
        res.reason === 'empty'
          ? isVi
            ? `❌ Chọn ít nhất 1 loại từ: <code>${VALID_CONTENT_TYPES.join(',')}</code> (hoặc <code>inherit</code>).`
            : `❌ Choose at least 1 type from: <code>${VALID_CONTENT_TYPES.join(',')}</code> (or <code>inherit</code>).`
          : s.toastChatNotFound;
      await replyText(env, chatId, msg, fetchImpl);
      return { handled: true, command: 'chatmedia', ok: false };
    }
    await replyText(
      env,
      chatId,
      res.allowedMediaTypes === null
        ? isVi
          ? `↩️ <code>${escapeHtml(res.chatId)}</code> đã đặt về kế thừa.`
          : `↩️ <code>${escapeHtml(res.chatId)}</code> reset to inherit.`
        : isVi
          ? `✅ <code>${escapeHtml(res.chatId)}</code> → <code>${escapeHtml(res.allowedMediaTypes)}</code>`
          : `✅ <code>${escapeHtml(res.chatId)}</code> → <code>${escapeHtml(res.allowedMediaTypes)}</code>`,
      fetchImpl
    );
    return { handled: true, command: 'chatmedia', ok: true, chatId: res.chatId, allowedMediaTypes: res.allowedMediaTypes };
  }

  if (cmd === 'filter') {
    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.filterUsage, fetchImpl);
      return { handled: true, command: 'filter' };
    }
    const row = await resolveAccountRow(db, target);
    if (!row) {
      await replyText(env, chatId, s.accountNotFound(escapeHtml(target)), fetchImpl);
      return { handled: true, command: 'filter' };
    }
    const sub = String(args[1] || '').toLowerCase();
    if (!sub) {
      const lines = [
        `<b>🎛 Filters: @${escapeHtml(row.username)}</b>`,
        `• media: <code>${escapeHtml(row.mediaTypesOverride || 'default')}</code>`,
        `• reposts: <code>${row.includeReposts === null ? 'default' : row.includeReposts ? 'on' : 'off'}</code>`,
        `• replies: <code>${row.includeReplies === null ? 'default' : row.includeReplies ? 'on' : 'off'}</code>`,
        `• quotes: <code>${row.includeQuotes === null ? 'default' : row.includeQuotes ? 'on' : 'off'}</code>`,
        `• allow: <code>${escapeHtml(row.keywordAllow?.length ? row.keywordAllow.join(', ') : '-')}</code>`,
        `• block: <code>${escapeHtml(row.keywordBlock?.length ? row.keywordBlock.join(', ') : '-')}</code>`,
        '',
        s.filterUsage,
      ];
      await replyText(env, chatId, lines.join('\n'), fetchImpl);
      return { handled: true, command: 'filter' };
    }
    const val = args.slice(2).join(' ').trim();
    if (sub === 'reset') {
      await updateAccountFilters(db, row.accountKey, { reset: true });
    } else if (sub === 'media') {
      await updateAccountFilters(db, row.accountKey, {
        mediaTypesOverride: !val || val === 'default' || val === 'all' ? null : val.toLowerCase(),
      });
    } else if (sub === 'reposts') {
      await updateAccountFilters(db, row.accountKey, {
        includeReposts: val === 'on' || val === 'true' ? true : val === 'off' || val === 'false' ? false : null,
      });
    } else if (sub === 'replies') {
      await updateAccountFilters(db, row.accountKey, {
        includeReplies: val === 'on' || val === 'true' ? true : val === 'off' || val === 'false' ? false : null,
      });
    } else if (sub === 'quotes') {
      await updateAccountFilters(db, row.accountKey, {
        includeQuotes: val === 'on' || val === 'true' ? true : val === 'off' || val === 'false' ? false : null,
      });
    } else if (sub === 'allow') {
      await updateAccountFilters(db, row.accountKey, {
        keywordAllow: !val || val === 'clear' || val === 'none' ? null : val,
      });
    } else if (sub === 'block') {
      await updateAccountFilters(db, row.accountKey, {
        keywordBlock: !val || val === 'clear' || val === 'none' ? null : val,
      });
    } else {
      await replyText(env, chatId, s.filterUsage, fetchImpl);
      return { handled: true, command: 'filter' };
    }
    await replyText(env, chatId, s.filterUpdated(escapeHtml(row.username)), fetchImpl);
    return { handled: true, command: 'filter' };
  }

  if (cmd === 'grab') {
    const link = extractXStatusLink(args.join(' '));
    if (!link) {
      await replyText(env, chatId, s.grabUsage, fetchImpl);
      return { handled: true, command: 'grab' };
    }
    await replyText(env, chatId, s.grabbing, fetchImpl);
    const task = (async () => {
      const budget = new SubrequestBudget(Number(env.MAX_SUBREQUESTS_PER_RUN) || 40);
      const wrappedFetch = budget.wrapFetch(fetchImpl);
      try {
        const allowedTypes = new Set(VALID_CONTENT_TYPES);
        const includeQuoteMedia = String(env.INCLUDE_QUOTE_MEDIA || 'false').toLowerCase() === 'true';
        const tweet = await fetchSingleTweetWithFallback(link.username, link.tweetId, db, env, {
          allowedTypes,
          includeQuoteMedia,
          fetchImpl: wrappedFetch,
        });
        if (!tweet) {
          await replyText(env, chatId, s.grabNotFound, fetchImpl);
          return;
        }
        const sendAsDocument = await getEffectiveSendAsDocument(db, env);
        const sensitiveMode = await getEffectiveSensitiveMode(db, env);
        const videoConfig = await getEffectiveVideoConfig(db, env);
        const workerPublicUrl = await getEffectiveWorkerPublicUrl(db, env);
        const includeAltText = String(env.INCLUDE_ALT_TEXT || 'false').toLowerCase() === 'true';
        await deliverTweet(tweet, { [String(chatId)]: tweet.media }, env, {
          fetchImpl: wrappedFetch,
          sendAsDocument,
          language: lang,
          sensitiveMode,
          includeAltText,
          sendDelayMs: 0,
          videoConfig,
          runContext: { largeVideoUploads: 0, maxLargeVideoUploads: 5 },
          workerPublicUrl,
          budget,
        });
        const activeChats = await listRecipientChats(db, env, { includeDisabled: false });
        if (activeChats.length) {
          const kb = activeChats.slice(0, 6).map((c) => [
            {
              text: `📤 ${truncateLabel(formatChatLabel(c), 24)}`,
              callback_data: `gr:f:${tweet.tweetId}:${c.chatId}`,
            },
          ]);
          await replyText(
            env,
            chatId,
            `<i>${escapeHtml(tweet.provider || 'fxtwitter')}</i> · @${escapeHtml(tweet.authorUsername)}`,
            fetchImpl,
            { inline_keyboard: kb }
          );
        }
      } catch (err) {
        if (err?.isBudgetExceeded) {
          const msg =
            lang === 'vi'
              ? '⚠️ Đã chạm giới hạn subrequest của Worker cho lượt /grab này. Thử lại sau hoặc giảm số video.'
              : '⚠️ Subrequest budget reached for this /grab request. Please retry shortly.';
          await replyText(env, chatId, msg, fetchImpl);
          return;
        }
        throw err;
      }
    })();
    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: 'grab' };
  }

  if (cmd === 'addchat') {
    if (!args.length) {
      await replyText(env, chatId, s.addchatUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const maxRecipients = getMaxRecipients(env);
    const parsedTarget = parseRecipientTarget(args[0]);
    const threadArg = args[1] && /^\d+$/.test(args[1]) ? Number(args[1]) : parsedTarget.threadId;
    const topicTitle = args.slice(args[1] && /^\d+$/.test(args[1]) ? 2 : 1).join(' ').trim() || null;
    if (!parsedTarget.valid) {
      await replyText(env, chatId, s.invalidChatId(escapeHtml(String(args[0] || '').trim())), fetchImpl);
      return { handled: true, command: cmd };
    }
    const targetKey = formatRecipientTarget(parsedTarget.chatId, threadArg);

    let meta = { threadId: threadArg || null, topicTitle };
    try {
      const info = await callTelegram(env.TELEGRAM_BOT_TOKEN, 'getChat', { chat_id: parsedTarget.chatId }, fetchImpl);
      meta = {
        ...meta,
        title: info?.result?.title || info?.result?.username || null,
        chatType: info?.result?.type || null,
      };
    } catch (err) {
      await replyText(
        env,
        chatId,
        s.chatVerifyFailed(escapeHtml(targetKey), escapeHtml(redactSecrets(err.message, env))),
        fetchImpl
      );
      return { handled: true, command: cmd };
    }

    const res = await addRecipientChat(db, env, targetKey, maxRecipients, meta);
    if (res.added) {
      const list = res.chats.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ');
      const markup = {
        inline_keyboard: [[{ text: s.btnConfigureChannel, callback_data: `rt:c:${res.chatId}:0` }]],
      };
      await replyText(
        env,
        chatId,
        s.addedChat(escapeHtml(res.chatId), res.chats.length, maxRecipients, list),
        fetchImpl,
        markup
      );
    } else if (res.reason === 'exists') {
      await replyText(env, chatId, s.chatExists(escapeHtml(res.chatId)), fetchImpl);
    } else if (res.reason === 'limit') {
      await replyText(env, chatId, s.chatLimit(maxRecipients), fetchImpl);
    } else {
      await replyText(env, chatId, s.invalidChatId(escapeHtml(args[0])), fetchImpl);
    }
    return { handled: true, command: cmd };
  }

  if (cmd === 'removechat' || cmd === 'delchat') {
    if (!args.length) {
      await replyText(env, chatId, s.removechatUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const maxRecipients = getMaxRecipients(env);
    const res = await removeRecipientChat(db, env, args[0]);
    if (res.removed) {
      const listText = res.chats.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') || s.none;
      await replyText(
        env,
        chatId,
        s.removedChat(escapeHtml(res.chatId), res.chats.length, maxRecipients, listText),
        fetchImpl
      );
    } else {
      await replyText(env, chatId, s.chatNotFound(escapeHtml(args[0])), fetchImpl);
    }
    return { handled: true, command: cmd };
  }

  if (cmd === 'dlq') {
    const items = await listDeadLetter(db, 15);
    if (!items.length) {
      await replyText(env, chatId, s.dlqEmpty, fetchImpl);
      return { handled: true, command: cmd };
    }
    const lines = [s.dlqHeader(items.length), ''];
    for (const item of items) {
      lines.push(
        `• <code>${escapeHtml(item.tweetId)}</code> (@${escapeHtml(item.accountKey)}) · <b>${escapeHtml(item.lastErrorCode || 'ERR')}</b> (${item.retryCount}x)`
      );
    }
    lines.push('', s.dlqHint);
    await replyText(env, chatId, lines.join('\n'), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'retry') {
    if (!args.length) {
      await replyText(env, chatId, s.retryUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const count = await requeueDeadLetter(db, args[0]);
    await replyText(env, chatId, s.retryDone(count), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'logs') {
    const type = (args[0] || '').toLowerCase() === 'runs' ? 'runs' : 'errors';
    const offset = ['errors', 'runs'].includes((args[0] || '').toLowerCase()) ? 1 : 0;
    let account = null;
    let limit = 10;
    for (const a of args.slice(offset)) {
      if (/^\d+$/.test(a)) limit = Math.max(1, Math.min(20, Number(a)));
      else account = a.replace(/^@+/, '');
    }
    const rows = await queryLogs(db, { type, account, limit });
    if (!rows.length) {
      await replyText(env, chatId, s.logsEmpty, fetchImpl);
      return { handled: true, command: cmd };
    }
    const tzSpec = await getEffectiveTimezone(db, env, lang);
    const lines = [`<b>📜 Logs (${type}, ${rows.length})</b>`, ''];
    if (type === 'runs') {
      for (const r of rows) {
        lines.push(
          `• <code>${escapeHtml(formatLocalTime(r.started_at, tzSpec, { includeDate: true, includeTzLabel: false }))}</code> [${escapeHtml(r.source)}] sent=${r.delivered} fail=${r.failed} sub=${r.subrequests_used}`
        );
      }
    } else {
      for (const r of rows) {
        lines.push(
          `• <code>${escapeHtml(formatLocalTime(r.ts, tzSpec, { includeDate: true, includeTzLabel: false }))}</code> <b>${escapeHtml(r.error_code)}</b> ${r.account_key ? `@${escapeHtml(r.account_key)}` : ''}: ${escapeHtml(redactSecrets(String(r.reason).slice(0, 80), env))}`
        );
      }
    }
    await replyText(env, chatId, lines.join('\n'), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'backup') {
    try {
      const backup = await exportBackup(db, env);
      const dateStamp = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', s.backupCaption(backup.accounts.length, backup.sentMedia.length));
      form.append('document', blob, `tw-to-tg-backup-${dateStamp}.json`);
      await callTelegram(env.TELEGRAM_BOT_TOKEN, 'sendDocument', form, fetchImpl, true);
    } catch (err) {
      await replyText(env, chatId, s.backupFailed(escapeHtml(redactSecrets(err.message, env))), fetchImpl);
    }
    return { handled: true, command: cmd };
  }

  if (cmd === 'check') {
    const singleUser = args[0] ? args[0].trim().replace(/^@+/, '') : null;
    if (singleUser && pollAccountFn) {
      const row = await resolveAccountRow(db, singleUser);
      if (!row || !row.isMonitored) {
        await replyText(env, chatId, s.checkNotMonitored(escapeHtml(singleUser)), fetchImpl);
        return { handled: true, command: cmd, notMonitored: true };
      }
    }
    const statusMsg = await replyText(
      env,
      chatId,
      singleUser ? s.checkingOne(escapeHtml(singleUser)) : s.checkingAll,
      fetchImpl
    );
    const statusMsgId = statusMsg?.result?.message_id || null;
    const task = executeCheckAndReply({
      db,
      env,
      lang,
      chatId,
      statusMsgId,
      singleUser,
      retryTarget: singleUser ? normUser(singleUser) : '_all',
      fetchImpl,
      runPollFn,
      pollAccountFn,
    });

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  if (cmd === 'backfill') {
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'status') {
      const view = await renderBackfillStatusView(db, env, lang);
      await replyText(env, chatId, view.text, fetchImpl, view.replyMarkup);
      return { handled: true, command: 'backfill_status' };
    }
    if (sub === 'cancel') {
      const target = args[1] ? args[1].trim().replace(/^@+/, '') : '';
      if (!target) {
        await replyText(env, chatId, s.backfillUsage, fetchImpl);
        return { handled: true, command: cmd };
      }
      const updated = await updateBackfillJobStatus(db, target, 'cancelled');
      if (updated > 0) {
        const jobRow = await getBackfillJobById(db, target);
        if (jobRow) await clearBackfillRetryMeta(db, jobRow.job_id);
      }
      await replyText(
        env,
        chatId,
        updated > 0 ? `✅ Backfill @${escapeHtml(target)} → <b>cancelled</b>.` : s.backfillEmpty,
        fetchImpl
      );
      return { handled: true, command: 'backfill_cancel' };
    }
    if (sub === 'resume') {
      const target = args[1] ? args[1].trim().replace(/^@+/, '') : '';
      if (!target) {
        await replyText(env, chatId, s.backfillUsage, fetchImpl);
        return { handled: true, command: cmd };
      }
      const jobRow = await getLatestResumableBackfillJob(db, target);
      if (!jobRow) {
        await replyText(env, chatId, s.backfillEmpty, fetchImpl);
        return { handled: true, command: 'backfill_resume', resumed: false };
      }
      await updateBackfillJobStatus(db, jobRow.job_id, 'running', { clearError: true });
      await clearBackfillRetryMeta(db, jobRow.job_id);

      const targetRow = await resolveAccountRow(db, jobRow.account_key || jobRow.username);
      if (targetRow && (processBackfillJobFn || pollAccountFn)) {
        const targetRecipients = await getRecipientsForAccount(db, env, targetRow.accountKey);
        const isVi = lang === 'vi';
        const statusMsg = await replyText(
          env,
          chatId,
          isVi
            ? `⏳ Đang tiếp tục kéo bù <b>@${escapeHtml(targetRow.username)}</b> (${jobRow.delivered_count}/${jobRow.requested_count})...`
            : `⏳ Resuming backfill <b>@${escapeHtml(targetRow.username)}</b> (${jobRow.delivered_count}/${jobRow.requested_count})...`,
          fetchImpl
        );
        const statusMsgId = statusMsg?.result?.message_id || null;
        const task = executeBackfillBatchAndReply({
          db,
          env,
          lang,
          chatId,
          statusMsgId,
          jobRow: { ...jobRow, status: 'running', last_error: null },
          targetRow,
          targetRecipients,
          force: Boolean(Number(jobRow.force_resend)),
          fetchImpl,
          pollAccountFn,
          processBackfillJobFn,
        });
        if (ctx?.waitUntil) ctx.waitUntil(task);
        else await task;
        return { handled: true, command: 'backfill_resume', resumed: true, jobId: jobRow.job_id, executed: true };
      }

      await replyText(
        env,
        chatId,
        `✅ Backfill @${escapeHtml(jobRow.username)} → <b>running</b>.`,
        fetchImpl
      );
      return { handled: true, command: 'backfill_resume', resumed: true, jobId: jobRow.job_id };
    }

    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.backfillUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const targetRow = await resolveAccountRow(db, target);
    if (!targetRow || !targetRow.isMonitored) {
      await replyText(env, chatId, s.checkNotMonitored(escapeHtml(target)), fetchImpl);
      return { handled: true, command: cmd, notMonitored: true };
    }
    const targetRecipients = await getRecipientsForAccount(db, env, targetRow.accountKey);
    if (!targetRecipients.length) {
      const markup = { inline_keyboard: [[{ text: s.btnOpenRouting, callback_data: 'rt:ls' }]] };
      await replyText(env, chatId, s.backfillNoRecipients(escapeHtml(targetRow.username)), fetchImpl, markup);
      return { handled: true, command: cmd, noRecipients: true };
    }

    const extraArgs = args.slice(1);
    const force = extraArgs.some((a) => String(a || '').trim().toLowerCase() === 'force');
    const numericArg = extraArgs.find((a) => /^\d+$/.test(String(a || '').trim()));
    const maxAllowed = Math.max(5, Number(env?.MAX_BACKFILL_COUNT) || 50);
    const rawCount = numericArg !== undefined ? Number(numericArg) : 2;
    const count = Math.max(1, Math.min(maxAllowed, Number.isFinite(rawCount) ? Math.floor(rawCount) : 2));
    const isVi = lang === 'vi';

    const statusMsg = await replyText(
      env,
      chatId,
      force
        ? isVi
          ? `⏳ Đang kéo bù (<b>FORCE</b>) ${count} bài gần nhất của <b>@${escapeHtml(targetRow.username)}</b>...`
          : `⏳ Backfilling (<b>FORCE</b>) last ${count} media post(s) for <b>@${escapeHtml(targetRow.username)}</b>...`
        : s.backfilling(escapeHtml(targetRow.username), count),
      fetchImpl
    );
    const statusMsgId = statusMsg?.result?.message_id || null;

    const task = (async () => {
      // Supersede any older active job for this account and pre-create checkpoint before Batch 1
      await cancelActiveBackfillJobsForAccount(db, targetRow.accountKey, { reason: 'superseded' });
      const jobId = await createOrUpdateBackfillJob(db, {
        username: targetRow.username,
        requestedCount: count,
        deliveredCount: 0,
        cursor: null,
        status: 'running',
        notifyChatId: String(chatId),
        forceResend: force,
        skippedCount: 0,
      });
      const jobRow = {
        job_id: jobId,
        account_key: targetRow.accountKey,
        username: targetRow.username,
        requested_count: count,
        delivered_count: 0,
        cursor: null,
        status: 'running',
        notify_chat_id: String(chatId),
        force_resend: force ? 1 : 0,
        skipped_count: 0,
      };
      return executeBackfillBatchAndReply({
        db,
        env,
        lang,
        chatId,
        statusMsgId,
        jobRow,
        targetRow,
        targetRecipients,
        force,
        fetchImpl,
        pollAccountFn,
        processBackfillJobFn,
      });
    })();

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  return { handled: false };
}
