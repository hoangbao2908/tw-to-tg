import { getFxBaseUrls, lookupProfileDetailed } from './fx.js';
import { deriveWebhookSecret, redactSecrets } from './security.js';
import {
  acquirePollLock,
  addRecipientChat,
  addTargetAccount,
  createOrUpdateBackfillJob,
  exportBackup,
  getAccountRow,
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  initStorage,
  listAccountsMap,
  listBackfillJobs,
  listDeadLetter,
  normUser,
  normalizeLanguage,
  queryLogs,
  releasePollLock,
  removeRecipientChat,
  removeTargetAccount,
  requeueDeadLetter,
  setAccountStatus,
  setLanguage,
  setSendAsDocument,
  updateBackfillJobStatus,
} from './storage.js';
import { callTelegram, escapeHtml } from './telegram.js';

export { deriveWebhookSecret };

const MAX_RECIPIENTS = 5;

const BOT_COMMANDS = [
  { command: 'list', description: 'List monitored X accounts & status' },
  { command: 'add', description: 'Add X account(s): /add user1 [--force]' },
  { command: 'remove', description: 'Remove X account(s): /remove user1' },
  { command: 'pause', description: 'Pause monitoring an account: /pause user' },
  { command: 'resume', description: 'Resume monitoring an account: /resume user' },
  { command: 'account', description: 'Show account details: /account user' },
  { command: 'listchat', description: 'List recipient chats/channels' },
  { command: 'addchat', description: 'Add recipient chat/channel: /addchat <id>' },
  { command: 'removechat', description: 'Remove recipient chat: /removechat <id>' },
  { command: 'check', description: 'Check for new media now: /check [user]' },
  { command: 'backfill', description: 'Backfill: /backfill user [1-50] | status | cancel' },
  { command: 'dlq', description: 'List tweets in Dead-Letter Queue' },
  { command: 'retry', description: 'Retry DLQ tweet: /retry <tweet_id|all>' },
  { command: 'logs', description: 'View logs: /logs [errors|runs] [user] [limit]' },
  { command: 'doc', description: 'Toggle uncompressed photos: /doc on|off' },
  { command: 'language', description: 'Set bot & caption language: /language en|vi' },
  { command: 'backup', description: 'Export D1 backup JSON to this chat' },
  { command: 'id', description: 'Show your Telegram User ID & Chat ID' },
  { command: 'help', description: 'Show command guide' },
];

const STATUS_ICON = {
  active: '🟢',
  paused: '⏸',
  error: '⚠️',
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
      '/addchat <code>&lt;chat_id&gt;</code> — Add a recipient chat or channel (max 5)',
      '/removechat <code>&lt;chat_id&gt;</code> — Remove a recipient chat or channel',
      '/check <code>[user]</code> — Poll for new media right now',
      '/backfill <code>@user [1-50]</code> — Resumable backfill (also <code>status</code>, <code>resume</code>, <code>cancel</code>)',
      '/dlq — View Dead-Letter Queue',
      '/retry <code>&lt;tweet_id|all&gt;</code> — Requeue failed tweet(s) from DLQ',
      '/logs <code>[errors|runs] [@user] [limit]</code> — Query recent logs',
      '/doc <code>[on|off]</code> — Toggle sending original uncompressed photos',
      '/language <code>[en|vi]</code> — Set bot &amp; caption language (default: en)',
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
      'Usage:\n• <code>/backfill @user [1-50]</code>\n• <code>/backfill status</code>\n• <code>/backfill resume @user</code>\n• <code>/backfill cancel @user</code>',
    backfilling: (u, n) => `⏳ Backfilling last ${n} media post(s) for <b>@${u}</b>...`,
    backfillQueued: (u, n, sent) =>
      `<b>⏳ Backfill job active</b>\n• @${u}: delivered ${sent}/${n} tweet(s). Remaining posts will continue automatically on cron.`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Backfill done</b>\n• @${u}: sent ${sent} tweet(s) (fetched ${fetched})`,
    backfillFailed: (err) => `❌ Backfill failed: ${err}`,
    backfillEmpty: 'No backfill jobs found.',
    dlqEmpty: '✅ Dead-Letter Queue is empty.',
    retryUsage: 'Usage: <code>/retry &lt;tweet_id|all&gt;</code>',
    retryDone: (n) => `🔁 Requeued <b>${n}</b> tweet(s) from DLQ into retry queue.`,
    logsEmpty: 'No log entries matching this filter.',
    backupCaption: (accounts, media) =>
      `💾 tw-to-tg D1 backup (v2) — ${accounts} account(s), ${media} tracked media row(s).`,
    backupFailed: (err) => `❌ Backup failed: ${err}`,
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
      '/addchat <code>&lt;chat_id&gt;</code> — Thêm chat/channel nhận ảnh (tối đa 5)',
      '/removechat <code>&lt;chat_id&gt;</code> — Xóa chat/channel nhận ảnh',
      '/check <code>[user]</code> — Quét bài mới ngay lập tức',
      '/backfill <code>@user [1-50]</code> — Kéo bù có resume (<code>status</code>, <code>resume</code>, <code>cancel</code>)',
      '/dlq — Xem danh sách bài lỗi trong DLQ',
      '/retry <code>&lt;tweet_id|all&gt;</code> — Thử gửi lại bài từ DLQ',
      '/logs <code>[errors|runs] [@user] [limit]</code> — Truy vấn lịch sử log &amp; lỗi',
      '/doc <code>[on|off]</code> — Bật/tắt gửi kèm file ảnh gốc không nén',
      '/language <code>[en|vi]</code> — Đổi ngôn ngữ bot &amp; caption (mặc định: en)',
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
      'Cách dùng:\n• <code>/backfill @user [1-50]</code>\n• <code>/backfill status</code>\n• <code>/backfill resume @user</code>\n• <code>/backfill cancel @user</code>',
    backfilling: (u, n) => `⏳ Đang kéo lại ${n} bài có media gần nhất của <b>@${u}</b>...`,
    backfillQueued: (u, n, sent) =>
      `<b>⏳ Đã tạo tác vụ kéo bù</b>\n• @${u}: đã gửi ${sent}/${n} bài. Phần còn lại sẽ tự động chạy tiếp qua cron.`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Kéo bù xong</b>\n• @${u}: đã gửi ${sent} bài (quét được ${fetched})`,
    backfillFailed: (err) => `❌ Kéo bù thất bại: ${err}`,
    backfillEmpty: 'Không có tác vụ kéo bù nào.',
    dlqEmpty: '✅ Hàng đợi DLQ đang trống.',
    retryUsage: 'Cách dùng: <code>/retry &lt;tweet_id|all&gt;</code>',
    retryDone: (n) => `🔁 Đã đưa <b>${n}</b> bài từ DLQ quay lại hàng đợi thử lại.`,
    logsEmpty: 'Không có bản ghi log nào khớp bộ lọc.',
    backupCaption: (accounts, media) =>
      `💾 Bản sao lưu D1 tw-to-tg (v2) — ${accounts} tài khoản, ${media} media đã theo dõi.`,
    backupFailed: (err) => `❌ Sao lưu thất bại: ${err}`,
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

export function isAuthorizedMessage(message, env) {
  const adminIds = parseAdminIds(env?.ADMIN_USER_ID);
  if (adminIds.size === 0) return false;
  const fromId = String(message?.from?.id || '').trim();
  return Boolean(fromId && adminIds.has(fromId));
}

async function replyText(env, chatId, text, fetchImpl) {
  return callTelegram(
    env.TELEGRAM_BOT_TOKEN,
    'sendMessage',
    {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    },
    fetchImpl
  );
}

function formatHelp(lang) {
  const s = getBotStrings(lang);
  return [s.helpTitle, '', ...s.helpLines].join('\n');
}

async function formatAccountsList(db, env, lang) {
  const s = getBotStrings(lang);
  const accounts = await getEffectiveAccounts(db, env);
  const recipients = await getEffectiveRecipients(db, env);
  const accountsMap = await listAccountsMap(db);
  const sendAsDoc = await getEffectiveSendAsDocument(db, env);
  const langUpper = lang.toUpperCase();
  const recList = recipients.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') || s.none;
  const lines = [
    s.listHeader(accounts.length),
    `${s.docLine(sendAsDoc)} · ${s.langLabel(langUpper)}`,
    s.recipientsLabel(recipients.length, MAX_RECIPIENTS, recList),
    '',
  ];

  if (!accounts.length) {
    lines.push(s.noAccounts);
    return lines.join('\n');
  }

  for (const username of accounts) {
    const info = accountsMap[normUser(username)];
    const icon = STATUS_ICON[info?.status || 'active'] || '🟢';
    if (!info || (!info.lastCheckedAt && !info.lastTweetId && !info.lastError)) {
      lines.push(`${icon} <b>@${escapeHtml(username)}</b> — ${s.pendingBaseline}`);
      continue;
    }
    const parts = [info.status !== 'active' ? info.status : null, s.sentLabel(Number(info.sentCount) || 0)].filter(Boolean);
    if (info.lastTweetId) parts.push(s.lastLabel(escapeHtml(info.lastTweetId)));
    if (info.lastErrorCode) parts.push(escapeHtml(info.lastErrorCode));
    else if (info.lastError) parts.push(s.errLabel(escapeHtml(redactSecrets(info.lastError, env))));
    lines.push(`${icon} <b>@${escapeHtml(username)}</b> — ${parts.join(' · ')}`);
  }

  return lines.join('\n');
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
    allowed_updates: ['message'],
  };
  if (secret) payload.secret_token = secret;

  await callTelegram(env.TELEGRAM_BOT_TOKEN, 'setWebhook', payload, fetchImpl);
  await callTelegram(env.TELEGRAM_BOT_TOKEN, 'setMyCommands', { commands: BOT_COMMANDS }, fetchImpl);

  return {
    webhookUrl,
    webhookSet: true,
    commandsSet: true,
    secretProtected: Boolean(secret),
    adminRestricted: parseAdminIds(env?.ADMIN_USER_ID).size > 0,
  };
}

export async function handleTelegramUpdate(
  update,
  env,
  { ctx = null, fetchImpl = fetch, runPollFn, pollAccountFn } = {}
) {
  const message = update?.message;
  if (!message?.chat?.id) {
    return { handled: false };
  }

  const envLang = normalizeLanguage(env?.BOT_LANGUAGE) || 'en';
  const envStrings = getBotStrings(envLang);

  // Forwarded post from a Channel/Group in private chat -> reply with its Chat ID without touching DB
  const fwdChat = message.forward_origin?.chat || message.forward_from_chat;
  if (fwdChat?.id && !String(message.text || '').trim().startsWith('/')) {
    if (message.chat.type === 'private' || isAuthorizedMessage(message, env)) {
      const title = escapeHtml(fwdChat.title || fwdChat.username || 'Channel');
      const chatType = escapeHtml(fwdChat.type || 'channel');
      await replyText(env, message.chat.id, envStrings.forwardedChatReply(title, escapeHtml(fwdChat.id), chatType), fetchImpl);
      return { handled: true, command: 'forwarded_id' };
    }
    return { handled: false, unauthorized: true };
  }

  if (!message.text) {
    return { handled: false };
  }

  const parsed = parseCommand(message.text);
  if (!parsed) return { handled: false };

  const chatId = message.chat.id;
  const fromId = message.from?.id;
  const { cmd, args } = parsed;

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
    await replyText(env, chatId, formatHelp(lang), fetchImpl);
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

    const baseUrls = getFxBaseUrls(env);
    const notes = [];

    for (const input of rawInputs) {
      const stripped = input
        .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, '')
        .replace(/^@+/, '')
        .split(/[/?#]/)[0];

      if (!/^[A-Za-z0-9_]{1,15}$/.test(stripped)) {
        notes.push(s.invalidUser(escapeHtml(input)));
        continue;
      }

      const lookup = await lookupProfileDetailed(stripped, { baseUrls, fetchImpl, maxAttempts: 2 });
      if ((lookup.status === 'not_found' || lookup.status === 'suspended') && !force) {
        notes.push(s.rejectedMissing(escapeHtml(stripped), escapeHtml(lookup.errorCode || lookup.status)));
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
    await replyText(env, chatId, `${notes.join('\n')}\n\n${s.currentList(listText)}`, fetchImpl);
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
    const lines = [
      `${icon} <b>@${escapeHtml(row.username)}</b> (${escapeHtml(row.status)})`,
      `• Monitored: <b>${row.isMonitored ? 'yes' : 'no'}</b>`,
      `• X User ID: <code>${escapeHtml(row.x_user_id || '-')}</code>`,
      `• Aliases: ${row.aliases.length ? row.aliases.map((a) => `@${escapeHtml(a)}`).join(', ') : s.none}`,
      `• Sent count: <b>${Number(row.sent_count) || 0}</b>`,
      `• Last tweet ID: <code>${escapeHtml(row.last_tweet_id || '-')}</code>`,
      `• Errors: ${Number(row.consecutive_errors) || 0} (404s: ${Number(row.consecutive_404) || 0})`,
    ];
    if (row.last_error_code || row.last_error) {
      lines.push(`• Last error: <code>${escapeHtml(row.last_error_code || '')}</code> ${escapeHtml(redactSecrets(row.last_error || '', env))}`);
    }
    if (row.next_poll_at) {
      lines.push(`• Next poll: <code>${escapeHtml(row.next_poll_at)}</code>`);
    }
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

  if (cmd === 'listchat' || cmd === 'listchats' || cmd === 'chats') {
    const recipients = await getEffectiveRecipients(db, env);
    const lines = [s.listchatHeader(recipients.length, MAX_RECIPIENTS), ''];
    if (!recipients.length) {
      lines.push(s.listchatEmpty);
    } else {
      for (const id of recipients) {
        lines.push(`• <code>${escapeHtml(id)}</code>`);
      }
    }
    lines.push('', s.listchatTip);
    await replyText(env, chatId, lines.join('\n'), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'addchat') {
    if (!args.length) {
      await replyText(env, chatId, s.addchatUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const rawChatId = String(args[0] || '').trim();
    if (!/^-?\d+$/.test(rawChatId)) {
      await replyText(env, chatId, s.invalidChatId(escapeHtml(rawChatId)), fetchImpl);
      return { handled: true, command: cmd };
    }

    let meta = {};
    try {
      const info = await callTelegram(env.TELEGRAM_BOT_TOKEN, 'getChat', { chat_id: rawChatId }, fetchImpl);
      meta = {
        title: info?.result?.title || info?.result?.username || null,
        chatType: info?.result?.type || null,
      };
    } catch (err) {
      await replyText(
        env,
        chatId,
        s.chatVerifyFailed(escapeHtml(rawChatId), escapeHtml(redactSecrets(err.message, env))),
        fetchImpl
      );
      return { handled: true, command: cmd };
    }

    const res = await addRecipientChat(db, env, rawChatId, MAX_RECIPIENTS, meta);
    if (res.added) {
      const list = res.chats.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ');
      await replyText(
        env,
        chatId,
        s.addedChat(escapeHtml(res.chatId), res.chats.length, MAX_RECIPIENTS, list),
        fetchImpl
      );
    } else if (res.reason === 'exists') {
      await replyText(env, chatId, s.chatExists(escapeHtml(res.chatId)), fetchImpl);
    } else if (res.reason === 'limit') {
      await replyText(env, chatId, s.chatLimit(MAX_RECIPIENTS), fetchImpl);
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
    const res = await removeRecipientChat(db, env, args[0]);
    if (res.removed) {
      const listText = res.chats.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') || s.none;
      await replyText(
        env,
        chatId,
        s.removedChat(escapeHtml(res.chatId), res.chats.length, MAX_RECIPIENTS, listText),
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
    const lines = [`<b>☠️ Dead-Letter Queue (${items.length})</b>`, ''];
    for (const item of items) {
      lines.push(
        `• <code>${escapeHtml(item.tweetId)}</code> (@${escapeHtml(item.accountKey)}) · <b>${escapeHtml(item.lastErrorCode || 'ERR')}</b> (${item.retryCount}x)`
      );
    }
    lines.push('', '<i>Use /retry &lt;tweet_id|all&gt; to requeue.</i>');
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
    const lines = [`<b>📜 Logs (${type}, ${rows.length})</b>`, ''];
    if (type === 'runs') {
      for (const r of rows) {
        lines.push(
          `• <code>${escapeHtml(r.started_at.slice(5, 16))}</code> [${escapeHtml(r.source)}] sent=${r.delivered} fail=${r.failed} sub=${r.subrequests_used}`
        );
      }
    } else {
      for (const r of rows) {
        lines.push(
          `• <code>${escapeHtml(r.ts.slice(5, 16))}</code> <b>${escapeHtml(r.error_code)}</b> ${r.account_key ? `@${escapeHtml(r.account_key)}` : ''}: ${escapeHtml(redactSecrets(String(r.reason).slice(0, 80), env))}`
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
    await replyText(
      env,
      chatId,
      singleUser ? s.checkingOne(escapeHtml(singleUser)) : s.checkingAll,
      fetchImpl
    );

    const task = (async () => {
      try {
        let results;
        let skipped = null;
        if (singleUser && pollAccountFn) {
          const runId = `bot_check_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const locked = await acquirePollLock(db, 'poll', runId, 'bot', 90);
          if (!locked) {
            await replyText(env, chatId, s.checkAlreadyRunning, fetchImpl);
            return;
          }
          try {
            const r = await pollAccountFn(singleUser, db, env, { fetchImpl });
            results = [r];
          } finally {
            await releasePollLock(db, 'poll', runId);
          }
        } else {
          const outcome = await runPollFn(env, { fetchImpl, source: 'bot' });
          if (Array.isArray(outcome)) {
            results = outcome;
          } else {
            skipped = outcome?.skipped || null;
            results = Array.isArray(outcome?.results) ? outcome.results : [];
          }
        }
        if (skipped === 'already_running') {
          await replyText(env, chatId, s.checkAlreadyRunning, fetchImpl);
          return;
        }
        const summary = results
          .map((r) => {
            if (r.error) return `• @${escapeHtml(r.username)}: ❌ ${escapeHtml(redactSecrets(r.error, env))}`;
            if (r.baseline) return s.checkBaseline(escapeHtml(r.username), r.fetched);
            return s.checkSent(escapeHtml(r.username), r.deliveredTweets, r.fetched);
          })
          .join('\n');
        await replyText(env, chatId, `${s.checkDoneTitle}\n${summary || s.none}`, fetchImpl);
      } catch (err) {
        await replyText(env, chatId, s.checkFailed(escapeHtml(redactSecrets(err.message, env))), fetchImpl);
      }
    })();

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  if (cmd === 'backfill') {
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'status') {
      const jobs = await listBackfillJobs(db, 10);
      if (!jobs.length) {
        await replyText(env, chatId, s.backfillEmpty, fetchImpl);
        return { handled: true, command: 'backfill_status' };
      }
      const lines = [`<b>⏳ Backfill Jobs (${jobs.length})</b>`, ''];
      for (const j of jobs) {
        lines.push(
          `• @${escapeHtml(j.username)} — <b>${escapeHtml(j.status)}</b> (${j.delivered_count}/${j.requested_count})`
        );
      }
      await replyText(env, chatId, lines.join('\n'), fetchImpl);
      return { handled: true, command: 'backfill_status' };
    }
    if (sub === 'cancel' || sub === 'resume') {
      const target = args[1] ? args[1].trim().replace(/^@+/, '') : '';
      if (!target) {
        await replyText(env, chatId, s.backfillUsage, fetchImpl);
        return { handled: true, command: cmd };
      }
      const nextStatus = sub === 'cancel' ? 'cancelled' : 'running';
      const updated = await updateBackfillJobStatus(db, target, nextStatus);
      await replyText(
        env,
        chatId,
        updated > 0 ? `✅ Backfill @${escapeHtml(target)} → <b>${nextStatus}</b>.` : s.backfillEmpty,
        fetchImpl
      );
      return { handled: true, command: `backfill_${sub}` };
    }

    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.backfillUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const maxAllowed = Math.max(5, Number(env?.MAX_BACKFILL_COUNT) || 50);
    const rawCount = args[1] ? Number(args[1]) : 2;
    const count = Math.max(1, Math.min(maxAllowed, Number.isFinite(rawCount) ? Math.floor(rawCount) : 2));

    await replyText(env, chatId, s.backfilling(escapeHtml(target), count), fetchImpl);

    const task = (async () => {
      if (count > 5) {
        const jobId = await createOrUpdateBackfillJob(db, {
          username: target,
          requestedCount: count,
          deliveredCount: 0,
          cursor: null,
          status: 'running',
        });
        await replyText(env, chatId, s.backfillQueued(escapeHtml(target), count, 0), fetchImpl);
        return { jobId };
      }

      const runId = `bot_bf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const locked = await acquirePollLock(db, 'poll', runId, 'bot_backfill', 90);
      if (!locked) {
        await replyText(env, chatId, s.checkAlreadyRunning, fetchImpl);
        return;
      }
      try {
        const r = await pollAccountFn(target, db, env, { backfill: count, fetchImpl });
        await replyText(
          env,
          chatId,
          s.backfillDone(escapeHtml(r.username), r.deliveredTweets, r.fetched),
          fetchImpl
        );
      } catch (err) {
        await replyText(env, chatId, s.backfillFailed(escapeHtml(redactSecrets(err.message, env))), fetchImpl);
      } finally {
        await releasePollLock(db, 'poll', runId);
      }
    })();

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  return { handled: false };
}
