const STATE_KEY = 'state:v1';
const MAX_SENT_ENTRIES = 2000;

export function normUser(username) {
  return String(username || '').trim().replace(/^@+/, '').toLowerCase();
}

export function cleanUsername(username) {
  return String(username || '').trim().replace(/^@+/, '');
}

export function parseAccountList(raw) {
  const seen = new Set();
  const list = [];
  const items = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const part of items) {
    const clean = cleanUsername(part);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
  }
  return list;
}

export function normalizeLanguage(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'en' || val === 'english') return 'en';
  if (val === 'vi' || val === 'vn' || val === 'vietnamese') return 'vi';
  return null;
}

export function parseChatIds(raw) {
  const seen = new Set();
  const list = [];
  const items = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const part of items) {
    const clean = String(part || '').trim();
    if (!/^-?\d+$/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    list.push(clean);
  }
  return list;
}

export async function loadState(kv) {
  if (!kv) {
    return {
      version: 1,
      accounts: {},
      sentMedia: {},
      targetAccounts: null,
      recipientChats: null,
      settings: { sendAsDocument: null, language: null },
    };
  }
  const raw = await kv.get(STATE_KEY, { type: 'json' });
  if (!raw || typeof raw !== 'object') {
    return {
      version: 1,
      accounts: {},
      sentMedia: {},
      targetAccounts: null,
      recipientChats: null,
      settings: { sendAsDocument: null, language: null },
    };
  }
  return {
    version: Number(raw.version) || 1,
    accounts: raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {},
    sentMedia: raw.sentMedia && typeof raw.sentMedia === 'object' ? raw.sentMedia : {},
    targetAccounts: Array.isArray(raw.targetAccounts) ? parseAccountList(raw.targetAccounts) : null,
    recipientChats: Array.isArray(raw.recipientChats) ? parseChatIds(raw.recipientChats) : null,
    settings:
      raw.settings && typeof raw.settings === 'object'
        ? {
            sendAsDocument:
              typeof raw.settings.sendAsDocument === 'boolean'
                ? raw.settings.sendAsDocument
                : null,
            language: normalizeLanguage(raw.settings.language),
          }
        : { sendAsDocument: null, language: null },
  };
}

export function getEffectiveAccounts(state, env) {
  if (Array.isArray(state?.targetAccounts)) {
    return parseAccountList(state.targetAccounts);
  }
  return parseAccountList(env?.TARGET_ACCOUNTS);
}

export function addTargetAccount(state, env, username) {
  const clean = cleanUsername(username);
  const current = getEffectiveAccounts(state, env);
  if (!Array.isArray(state.targetAccounts)) {
    state.targetAccounts = [...current];
  }
  const exists = state.targetAccounts.some((u) => u.toLowerCase() === clean.toLowerCase());
  if (exists || !clean) {
    return { added: false, username: clean, accounts: state.targetAccounts };
  }
  state.targetAccounts.push(clean);
  return { added: true, username: clean, accounts: state.targetAccounts };
}

export function removeTargetAccount(state, env, username) {
  const key = normUser(username);
  const current = getEffectiveAccounts(state, env);
  if (!Array.isArray(state.targetAccounts)) {
    state.targetAccounts = [...current];
  }
  const before = state.targetAccounts.length;
  state.targetAccounts = state.targetAccounts.filter((u) => u.toLowerCase() !== key);
  return { removed: state.targetAccounts.length < before, accounts: state.targetAccounts };
}

export function getEffectiveSendAsDocument(state, env) {
  if (typeof state?.settings?.sendAsDocument === 'boolean') {
    return state.settings.sendAsDocument;
  }
  return String(env?.SEND_AS_DOCUMENT || 'false').toLowerCase() === 'true';
}

export function setSendAsDocument(state, enabled) {
  if (!state.settings || typeof state.settings !== 'object') {
    state.settings = { sendAsDocument: null, language: null };
  }
  state.settings.sendAsDocument = Boolean(enabled);
}

export function getEffectiveLanguage(state, env) {
  const fromState = normalizeLanguage(state?.settings?.language);
  if (fromState) return fromState;
  return normalizeLanguage(env?.BOT_LANGUAGE) || 'en';
}

export function setLanguage(state, lang) {
  const normalized = normalizeLanguage(lang);
  if (!normalized) return null;
  if (!state.settings || typeof state.settings !== 'object') {
    state.settings = { sendAsDocument: null, language: null };
  }
  state.settings.language = normalized;
  return normalized;
}

export function getEffectiveRecipients(state, env) {
  if (Array.isArray(state?.recipientChats)) {
    return parseChatIds(state.recipientChats);
  }
  return parseChatIds(env?.TELEGRAM_CHAT_ID);
}

export function addRecipientChat(state, env, rawChatId, maxRecipients = 5) {
  const clean = String(rawChatId || '').trim();
  if (!/^-?\d+$/.test(clean)) {
    return { added: false, reason: 'invalid', chatId: clean, chats: getEffectiveRecipients(state, env) };
  }
  const current = getEffectiveRecipients(state, env);
  if (!Array.isArray(state.recipientChats)) {
    state.recipientChats = [...current];
  }
  if (state.recipientChats.includes(clean)) {
    return { added: false, reason: 'exists', chatId: clean, chats: state.recipientChats };
  }
  if (state.recipientChats.length >= maxRecipients) {
    return { added: false, reason: 'limit', chatId: clean, chats: state.recipientChats };
  }
  state.recipientChats.push(clean);
  return { added: true, chatId: clean, chats: state.recipientChats };
}

export function removeRecipientChat(state, env, rawChatId) {
  const clean = String(rawChatId || '').trim();
  const current = getEffectiveRecipients(state, env);
  if (!Array.isArray(state.recipientChats)) {
    state.recipientChats = [...current];
  }
  const before = state.recipientChats.length;
  state.recipientChats = state.recipientChats.filter((id) => id !== clean);
  return { removed: state.recipientChats.length < before, chatId: clean, chats: state.recipientChats };
}

export async function saveState(kv, state) {
  if (!kv) return;
  const entries = Object.entries(state.sentMedia || {});
  if (entries.length > MAX_SENT_ENTRIES) {
    entries.sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')));
    state.sentMedia = Object.fromEntries(entries.slice(0, MAX_SENT_ENTRIES));
  }
  await kv.put(STATE_KEY, JSON.stringify(state));
}

export function hasAccount(state, username) {
  return Boolean(state.accounts[normUser(username)]);
}

export function getLastTweetId(state, username) {
  return state.accounts[normUser(username)]?.lastTweetId || null;
}

export function getMediaStatus(state, tweetId, mediaId) {
  return state.sentMedia[`${tweetId}:${mediaId}`]?.status || null;
}

export function isMediaSeen(state, tweetId, mediaId) {
  return getMediaStatus(state, tweetId, mediaId) !== null;
}

export function isMediaDelivered(state, tweetId, mediaId) {
  const status = getMediaStatus(state, tweetId, mediaId);
  return status === 'sent' || status === 'link';
}

export function markMedia(state, username, tweetId, mediaId, status = 'sent') {
  state.sentMedia[`${tweetId}:${mediaId}`] = {
    account: normUser(username),
    status,
    at: new Date().toISOString(),
  };
}

export function markBaseline(state, username, lastTweetId, mediaKeys) {
  const key = normUser(username);
  const now = new Date().toISOString();
  state.accounts[key] = {
    username,
    lastTweetId: lastTweetId || null,
    lastCheckedAt: now,
    lastError: null,
    sentCount: 0,
  };
  for (const [tweetId, mediaId] of mediaKeys) {
    const mediaKey = `${tweetId}:${mediaId}`;
    if (!state.sentMedia[mediaKey]) {
      state.sentMedia[mediaKey] = { account: key, status: 'baseline', at: now };
    }
  }
}

export function updateAccount(state, username, { lastTweetId, lastError = null, incrementSent = 0 } = {}) {
  const key = normUser(username);
  const existing = state.accounts[key] || {
    username,
    lastTweetId: null,
    lastCheckedAt: null,
    lastError: null,
    sentCount: 0,
  };
  existing.username = username;
  if (lastTweetId !== undefined && lastTweetId !== null) {
    existing.lastTweetId = String(lastTweetId);
  }
  existing.lastCheckedAt = new Date().toISOString();
  existing.lastError = lastError;
  existing.sentCount = (Number(existing.sentCount) || 0) + Math.max(0, Number(incrementSent) || 0);
  state.accounts[key] = existing;
}
