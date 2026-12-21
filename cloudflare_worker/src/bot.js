import { fetchProfile } from './fx.js';
import {
  addRecipientChat,
  addTargetAccount,
  getEffectiveAccounts,
  getEffectiveLanguage,
  getEffectiveRecipients,
  getEffectiveSendAsDocument,
  loadState,
  normUser,
  normalizeLanguage,
  removeRecipientChat,
  removeTargetAccount,
  saveState,
  setLanguage,
  setSendAsDocument,
} from './storage.js';
import { callTelegram, escapeHtml } from './telegram.js';

const MAX_RECIPIENTS = 5;

const BOT_COMMANDS = [
  { command: 'list', description: 'List monitored X accounts & status' },
  { command: 'add', description: 'Add X account(s): /add user1 [user2]' },
  { command: 'remove', description: 'Remove X account(s): /remove user1' },
  { command: 'listchat', description: 'List recipient chats/channels' },
  { command: 'addchat', description: 'Add recipient chat/channel: /addchat <id>' },
  { command: 'removechat', description: 'Remove recipient chat: /removechat <id>' },
  { command: 'check', description: 'Check for new media now: /check [user]' },
  { command: 'backfill', description: 'Send last N posts: /backfill user [1-5]' },
  { command: 'doc', description: 'Toggle uncompressed photos: /doc on|off' },
  { command: 'language', description: 'Set bot & caption language: /language en|vi' },
  { command: 'id', description: 'Show your Telegram User ID & Chat ID' },
  { command: 'help', description: 'Show command guide' },
];

const BOT_STRINGS = {
  en: {
    helpTitle: '<b>🤖 tw-to-tg Bot Commands</b>',
    helpLines: [
      '/list — List monitored X accounts &amp; status',
      '/add <code>@user1 [user2]</code> — Add account(s) to monitor',
      '/remove <code>@user1 [user2]</code> — Stop monitoring account(s)',
      '/listchat — List recipient chats &amp; channels',
      '/addchat <code>&lt;chat_id&gt;</code> — Add a recipient chat or channel (max 5)',
      '/removechat <code>&lt;chat_id&gt;</code> — Remove a recipient chat or channel',
      '/check <code>[user]</code> — Poll for new media right now',
      '/backfill <code>@user [1-5]</code> — Send last N media posts (default 2)',
      '/doc <code>[on|off]</code> — Toggle sending original uncompressed photos',
      '/language <code>[en|vi]</code> — Set bot &amp; caption language (default: en)',
      '/id — Show your Telegram User ID &amp; Chat ID',
      '/help — Show this help message',
    ],
    adminTip:
      '\n\n<i>Tip: lock bot commands to your account with</i> <code>npx wrangler secret put ADMIN_USER_ID</code> <i>(use /id to get yours).</i>',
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
    addUsage: 'Usage: <code>/add username1 [username2]</code>',
    invalidUser: (u) => `❌ <code>${u}</code>: invalid X username.`,
    addedVerified: (u) => `✅ Added <b>@${u}</b> (first run records baseline).`,
    addedUnverified: (u, note) =>
      `⚠️ Added <b>@${u}</b> (unverified right now — ${note}, will retry on next poll).`,
    alreadyInList: (u) => `ℹ️ <b>@${u}</b> is already in the list.`,
    currentList: (list) => `📋 Current list: ${list}`,
    removeUsage: 'Usage: <code>/remove username1 [username2]</code>',
    removedUser: (u) => `🗑 Removed <b>@${u}</b>.`,
    notInList: (u) => `ℹ️ <b>@${u}</b> was not in the list.`,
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
    addedChat: (id, count, max, list) =>
      `✅ Added recipient <code>${id}</code>.\n📬 Recipients (${count}/${max}): ${list}\n\n<i>Note: for channels/groups, make sure the bot is an Admin; for users, they must press /start on the bot first.</i>`,
    chatExists: (id) => `ℹ️ <code>${id}</code> is already a recipient.`,
    chatLimit: (max) =>
      `⚠️ Limit reached (${max} recipients max on Cloudflare Free tier). Remove one first with <code>/removechat &lt;id&gt;</code>.`,
    invalidChatId: (id) => `❌ Invalid Chat ID: <code>${id}</code>`,
    removechatUsage: 'Usage: <code>/removechat &lt;chat_id&gt;</code>',
    removedChat: (id, count, max, list) =>
      `🗑 Removed recipient <code>${id}</code>.\n📬 Recipients (${count}/${max}): ${list}`,
    chatNotFound: (id) => `ℹ️ <code>${id}</code> was not in recipients.`,
    checkingOne: (u) => `⏳ Checking <b>@${u}</b>...`,
    checkingAll: '⏳ Checking all accounts...',
    checkDoneTitle: '<b>✅ Check done</b>',
    checkBaseline: (u, n) => `• @${u}: baseline recorded (${n} tweets)`,
    checkSent: (u, sent, fetched) => `• @${u}: sent ${sent} tweet(s) (fetched ${fetched})`,
    checkFailed: (err) => `❌ Check failed: ${err}`,
    backfillUsage: 'Usage: <code>/backfill username [1-5]</code>',
    backfilling: (u, n) => `⏳ Backfilling last ${n} media post(s) for <b>@${u}</b>...`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Backfill done</b>\n• @${u}: sent ${sent} tweet(s) (fetched ${fetched})`,
    backfillFailed: (err) => `❌ Backfill failed: ${err}`,
  },
  vi: {
    helpTitle: '<b>🤖 Danh sách lệnh Bot tw-to-tg</b>',
    helpLines: [
      '/list — Xem danh sách tài khoản X &amp; trạng thái',
      '/add <code>@user1 [user2]</code> — Thêm tài khoản cần theo dõi',
      '/remove <code>@user1 [user2]</code> — Ngừng theo dõi tài khoản',
      '/listchat — Xem danh sách chat/channel nhận ảnh',
      '/addchat <code>&lt;chat_id&gt;</code> — Thêm chat/channel nhận ảnh (tối đa 5)',
      '/removechat <code>&lt;chat_id&gt;</code> — Xóa chat/channel nhận ảnh',
      '/check <code>[user]</code> — Quét bài mới ngay lập tức',
      '/backfill <code>@user [1-5]</code> — Gửi bù N bài có media gần nhất (mặc định 2)',
      '/doc <code>[on|off]</code> — Bật/tắt gửi kèm file ảnh gốc không nén',
      '/language <code>[en|vi]</code> — Đổi ngôn ngữ bot &amp; caption (mặc định: en)',
      '/id — Xem Telegram User ID &amp; Chat ID của bạn',
      '/help — Xem hướng dẫn lệnh này',
    ],
    adminTip:
      '\n\n<i>Mẹo: khóa quyền điều khiển bot cho riêng bạn bằng</i> <code>npx wrangler secret put ADMIN_USER_ID</code> <i>(gửi /id để lấy ID).</i>',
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
    addUsage: 'Cách dùng: <code>/add username1 [username2]</code>',
    invalidUser: (u) => `❌ <code>${u}</code>: tên tài khoản X không hợp lệ.`,
    addedVerified: (u) => `✅ Đã thêm <b>@${u}</b> (lượt đầu sẽ ghi nhận mốc baseline).`,
    addedUnverified: (u, note) =>
      `⚠️ Đã thêm <b>@${u}</b> (chưa xác thực được lúc này — ${note}, sẽ thử lại ở lượt quét tới).`,
    alreadyInList: (u) => `ℹ️ <b>@${u}</b> đã có trong danh sách rồi.`,
    currentList: (list) => `📋 Danh sách hiện tại: ${list}`,
    removeUsage: 'Cách dùng: <code>/remove username1 [username2]</code>',
    removedUser: (u) => `🗑 Đã xóa <b>@${u}</b>.`,
    notInList: (u) => `ℹ️ <b>@${u}</b> không có trong danh sách.`,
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
    addedChat: (id, count, max, list) =>
      `✅ Đã thêm nơi nhận <code>${id}</code>.\n📬 Nơi nhận (${count}/${max}): ${list}\n\n<i>Lưu ý: với channel/nhóm, cần thêm bot làm Admin; với người dùng cá nhân, họ cần bấm /start với bot trước.</i>`,
    chatExists: (id) => `ℹ️ <code>${id}</code> đã có trong danh sách nhận.`,
    chatLimit: (max) =>
      `⚠️ Đã đạt giới hạn (${max} nơi nhận tối đa trên gói Cloudflare Free). Hãy xóa bớt bằng <code>/removechat &lt;id&gt;</code>.`,
    invalidChatId: (id) => `❌ Chat ID không hợp lệ: <code>${id}</code>`,
    removechatUsage: 'Cách dùng: <code>/removechat &lt;chat_id&gt;</code>',
    removedChat: (id, count, max, list) =>
      `🗑 Đã xóa nơi nhận <code>${id}</code>.\n📬 Nơi nhận (${count}/${max}): ${list}`,
    chatNotFound: (id) => `ℹ️ <code>${id}</code> không có trong danh sách nhận.`,
    checkingOne: (u) => `⏳ Đang quét <b>@${u}</b>...`,
    checkingAll: '⏳ Đang quét toàn bộ tài khoản...',
    checkDoneTitle: '<b>✅ Quét xong</b>',
    checkBaseline: (u, n) => `• @${u}: đã ghi nhận mốc baseline (${n} bài)`,
    checkSent: (u, sent, fetched) => `• @${u}: đã gửi ${sent} bài (quét được ${fetched})`,
    checkFailed: (err) => `❌ Quét thất bại: ${err}`,
    backfillUsage: 'Cách dùng: <code>/backfill username [1-5]</code>',
    backfilling: (u, n) => `⏳ Đang kéo lại ${n} bài có media gần nhất của <b>@${u}</b>...`,
    backfillDone: (u, sent, fetched) =>
      `<b>✅ Kéo bù xong</b>\n• @${u}: đã gửi ${sent} bài (quét được ${fetched})`,
    backfillFailed: (err) => `❌ Kéo bù thất bại: ${err}`,
  },
};

function getBotStrings(lang) {
  return BOT_STRINGS[lang === 'vi' ? 'vi' : 'en'];
}

export function deriveWebhookSecret(env) {
  const raw = String(env?.WEBHOOK_SECRET || env?.TRIGGER_KEY || '').trim();
  if (!raw) return '';
  return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 256);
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
  const fromId = String(message?.from?.id || '').trim();
  const chatId = String(message?.chat?.id || '').trim();
  const targetChannelId = String(env?.TELEGRAM_CHAT_ID || '').trim();

  if (adminIds.size > 0) {
    return (
      (fromId && adminIds.has(fromId)) ||
      (chatId && adminIds.has(chatId)) ||
      (targetChannelId && chatId === targetChannelId)
    );
  }
  return message?.chat?.type === 'private';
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

function formatAccountsList(state, env, lang) {
  const s = getBotStrings(lang);
  const accounts = getEffectiveAccounts(state, env);
  const recipients = getEffectiveRecipients(state, env);
  const sendAsDoc = getEffectiveSendAsDocument(state, env);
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
    const info = state.accounts?.[normUser(username)];
    if (!info) {
      lines.push(`• <b>@${escapeHtml(username)}</b> — ${s.pendingBaseline}`);
      continue;
    }
    const parts = [s.sentLabel(Number(info.sentCount) || 0)];
    if (info.lastTweetId) parts.push(s.lastLabel(escapeHtml(info.lastTweetId)));
    if (info.lastError) parts.push(s.errLabel(escapeHtml(info.lastError)));
    lines.push(`• <b>@${escapeHtml(username)}</b> — ${parts.join(' · ')}`);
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
  const secret = deriveWebhookSecret(env);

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

  // Forwarded post from a Channel/Group in private chat -> reply with its Chat ID
  const fwdChat = message.forward_origin?.chat || message.forward_from_chat;
  if (fwdChat?.id && !String(message.text || '').trim().startsWith('/')) {
    if (message.chat.type === 'private' || isAuthorizedMessage(message, env)) {
      const state = await loadState(env.STATE_KV);
      const s = getBotStrings(getEffectiveLanguage(state, env));
      const title = escapeHtml(fwdChat.title || fwdChat.username || 'Channel');
      const chatType = escapeHtml(fwdChat.type || 'channel');
      await replyText(env, message.chat.id, s.forwardedChatReply(title, escapeHtml(fwdChat.id), chatType), fetchImpl);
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
      const state = await loadState(env.STATE_KV);
      const s = getBotStrings(getEffectiveLanguage(state, env));
      await replyText(env, chatId, s.idReply(escapeHtml(fromId), escapeHtml(chatId)), fetchImpl);
      return { handled: true, command: 'id' };
    }
    return { handled: false, unauthorized: true };
  }

  if (!isAuthorizedMessage(message, env)) {
    return { handled: false, unauthorized: true };
  }

  const state = await loadState(env.STATE_KV);
  const lang = getEffectiveLanguage(state, env);
  const s = getBotStrings(lang);

  const noAdminConfigured = parseAdminIds(env?.ADMIN_USER_ID).size === 0;
  const adminTip = noAdminConfigured ? s.adminTip : '';

  if (cmd === 'start' || cmd === 'help') {
    await replyText(env, chatId, formatHelp(lang) + adminTip, fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'list' || cmd === 'accounts') {
    await replyText(env, chatId, formatAccountsList(state, env, lang), fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'add') {
    const rawInputs = args.map((a) => a.trim()).filter(Boolean);
    if (!rawInputs.length) {
      await replyText(env, chatId, s.addUsage, fetchImpl);
      return { handled: true, command: cmd };
    }

    const baseUrl = String(env.FXTWITTER_BASE_URL || 'https://api.fxtwitter.com').replace(/\/+$/, '');
    const notes = [];
    let changed = false;

    for (const input of rawInputs) {
      const stripped = input
        .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, '')
        .replace(/^@+/, '')
        .split(/[/?#]/)[0];

      if (!/^[A-Za-z0-9_]{1,15}$/.test(stripped)) {
        notes.push(s.invalidUser(escapeHtml(input)));
        continue;
      }

      let canonical = stripped;
      let verified = false;
      let verifyNote = '';
      try {
        const profile = await fetchProfile(stripped, { baseUrl, fetchImpl });
        if (profile) {
          canonical = String(profile.screen_name || stripped);
          verified = true;
        } else {
          verifyNote = 'FxTwitter returned 404';
        }
      } catch (err) {
        verifyNote = err.message || 'lookup error';
      }

      const res = addTargetAccount(state, env, canonical);
      if (res.added) {
        changed = true;
        if (verified) {
          notes.push(s.addedVerified(escapeHtml(canonical)));
        } else {
          notes.push(s.addedUnverified(escapeHtml(canonical), escapeHtml(verifyNote)));
        }
      } else {
        notes.push(s.alreadyInList(escapeHtml(canonical)));
      }
    }

    if (changed) {
      await saveState(env.STATE_KV, state);
    }
    const listText = getEffectiveAccounts(state, env).map((u) => `@${escapeHtml(u)}`).join(', ') || s.empty;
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
    let changed = false;

    for (const user of targets) {
      const res = removeTargetAccount(state, env, user);
      if (res.removed) {
        changed = true;
        notes.push(s.removedUser(escapeHtml(user)));
      } else {
        notes.push(s.notInList(escapeHtml(user)));
      }
    }

    if (changed) {
      await saveState(env.STATE_KV, state);
    }
    const listText = getEffectiveAccounts(state, env).map((u) => `@${escapeHtml(u)}`).join(', ') || s.empty;
    await replyText(env, chatId, `${notes.join('\n')}\n\n${s.currentList(listText)}`, fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'doc') {
    const arg = (args[0] || '').toLowerCase();
    if (arg === 'on' || arg === 'true' || arg === '1') {
      setSendAsDocument(state, true);
      await saveState(env.STATE_KV, state);
      await replyText(env, chatId, s.docOn, fetchImpl);
    } else if (arg === 'off' || arg === 'false' || arg === '0') {
      setSendAsDocument(state, false);
      await saveState(env.STATE_KV, state);
      await replyText(env, chatId, s.docOff, fetchImpl);
    } else {
      const current = getEffectiveSendAsDocument(state, env);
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

    setLanguage(state, chosen);
    await saveState(env.STATE_KV, state);
    await replyText(env, chatId, chosen === 'vi' ? s.langSetVi : s.langSetEn, fetchImpl);
    return { handled: true, command: cmd };
  }

  if (cmd === 'listchat' || cmd === 'listchats' || cmd === 'chats') {
    const recipients = getEffectiveRecipients(state, env);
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
    const res = addRecipientChat(state, env, args[0], MAX_RECIPIENTS);
    if (res.added) {
      await saveState(env.STATE_KV, state);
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
    const res = removeRecipientChat(state, env, args[0]);
    if (res.removed) {
      await saveState(env.STATE_KV, state);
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
        if (singleUser && pollAccountFn) {
          const freshState = await loadState(env.STATE_KV);
          const r = await pollAccountFn(singleUser, freshState, env, { fetchImpl });
          await saveState(env.STATE_KV, freshState);
          results = [r];
        } else {
          results = await runPollFn(env, { fetchImpl });
        }
        const summary = results
          .map((r) => {
            if (r.error) return `• @${escapeHtml(r.username)}: ❌ ${escapeHtml(r.error)}`;
            if (r.baseline) return s.checkBaseline(escapeHtml(r.username), r.fetched);
            return s.checkSent(escapeHtml(r.username), r.deliveredTweets, r.fetched);
          })
          .join('\n');
        await replyText(env, chatId, `${s.checkDoneTitle}\n${summary || s.none}`, fetchImpl);
      } catch (err) {
        await replyText(env, chatId, s.checkFailed(escapeHtml(err.message)), fetchImpl);
      }
    })();

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  if (cmd === 'backfill') {
    const target = args[0] ? args[0].trim().replace(/^@+/, '') : '';
    if (!target) {
      await replyText(env, chatId, s.backfillUsage, fetchImpl);
      return { handled: true, command: cmd };
    }
    const rawCount = args[1] ? Number(args[1]) : 2;
    const count = Math.max(1, Math.min(5, Number.isFinite(rawCount) ? Math.floor(rawCount) : 2));

    await replyText(env, chatId, s.backfilling(escapeHtml(target), count), fetchImpl);

    const task = (async () => {
      try {
        const freshState = await loadState(env.STATE_KV);
        const r = await pollAccountFn(target, freshState, env, { backfill: count, fetchImpl });
        await saveState(env.STATE_KV, freshState);
        await replyText(
          env,
          chatId,
          s.backfillDone(escapeHtml(r.username), r.deliveredTweets, r.fetched),
          fetchImpl
        );
      } catch (err) {
        await replyText(env, chatId, s.backfillFailed(escapeHtml(err.message)), fetchImpl);
      }
    })();

    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
    return { handled: true, command: cmd };
  }

  return { handled: false };
}
