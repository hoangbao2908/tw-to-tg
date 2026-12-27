import {
  DEFAULT_CONTENT_TYPES,
  parseContentTypes,
} from '../providers/contract.js';
import {
  formatRecipientTarget,
  normUser,
  nowIso,
  parseAllowedAccounts,
  parseChatIds,
  parseRecipientTarget,
  runBatchChunked,
} from './helpers.js';
import { getSetting, setSetting } from './schema.js';
import { listMonitoredAccountsWithMeta, resolveAccountKey, seedAccountsIfNeeded } from './accounts.js';
import { normalizeContentTypeList } from './settings.js';

export async function seedRecipientsIfNeeded(db, env) {
  const seeded = await getSetting(db, 'recipients_seeded');
  if (seeded === 'true') return;
  const envChats = parseChatIds(env?.TELEGRAM_CHAT_ID);
  const ts = nowIso();
  const stmts = envChats.map((chatId) =>
    db
      .prepare(
        `INSERT INTO recipient_chats (chat_id, status, added_at)
         VALUES (?, 'active', ?)
         ON CONFLICT(chat_id) DO NOTHING`
      )
      .bind(chatId, ts)
  );
  stmts.push(
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('recipients_seeded', 'true', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(ts)
  );
  await runBatchChunked(db, stmts);
}

export async function setChatAllowedMediaTypes(db, env, rawChatId, typesOrNull) {
  const chat = await getRecipientChat(db, env, rawChatId);
  if (!chat) return { updated: false, reason: 'chat_not_found' };
  if (typesOrNull === null || typesOrNull === undefined || String(typesOrNull).trim().toLowerCase() === 'inherit') {
    await db
      .prepare('UPDATE recipient_chats SET allowed_media_types = NULL WHERE chat_id = ?')
      .bind(chat.chatId)
      .run();
    return { updated: true, chatId: chat.chatId, allowedMediaTypes: null };
  }
  const normalized = normalizeContentTypeList(typesOrNull);
  if (!normalized.length) {
    return { updated: false, reason: 'empty' };
  }
  const csv = normalized.join(',');
  await db
    .prepare('UPDATE recipient_chats SET allowed_media_types = ? WHERE chat_id = ?')
    .bind(csv, chat.chatId)
    .run();
  return { updated: true, chatId: chat.chatId, allowedMediaTypes: csv, types: normalized };
}

export function resolveChatMediaTypes(chatRow, accountRow, globalDefaultTypes = new Set(DEFAULT_CONTENT_TYPES)) {
  const baseGlobal =
    globalDefaultTypes instanceof Set && globalDefaultTypes.size
      ? globalDefaultTypes
      : parseContentTypes(globalDefaultTypes, DEFAULT_CONTENT_TYPES);
  if (chatRow?.allowedMediaTypes) {
    return parseContentTypes(chatRow.allowedMediaTypes, [...baseGlobal]);
  }
  if (chatRow?.allowed_media_types) {
    return parseContentTypes(chatRow.allowed_media_types, [...baseGlobal]);
  }
  const accOverride = accountRow?.mediaTypesOverride ?? accountRow?.media_types_override;
  if (accOverride) {
    return parseContentTypes(accOverride, [...baseGlobal]);
  }
  return new Set(baseGlobal);
}

export async function getEffectiveRecipients(db, env) {
  const seeded = await getSetting(db, 'recipients_seeded');
  if (seeded !== 'true') {
    return parseChatIds(env?.TELEGRAM_CHAT_ID);
  }
  const res = await db
    .prepare("SELECT chat_id FROM recipient_chats WHERE status = 'active' ORDER BY added_at ASC, chat_id ASC")
    .all();
  return (res?.results || []).map((r) => r.chat_id);
}

export async function listRecipientChats(db, env, { includeDisabled = false } = {}) {
  await seedRecipientsIfNeeded(db, env);
  const sql = includeDisabled
    ? 'SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats ORDER BY added_at ASC, chat_id ASC'
    : "SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats WHERE status = 'active' ORDER BY added_at ASC, chat_id ASC";
  const res = await db.prepare(sql).all();
  return (res?.results || []).map((r) => {
    const parsed = parseRecipientTarget(r.chat_id);
    const threadId = r.thread_id !== null && r.thread_id !== undefined ? Number(r.thread_id) : parsed.threadId;
    return {
      chatId: String(r.chat_id),
      rawChatId: parsed.chatId,
      threadId: threadId && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
      topicTitle: r.topic_title || null,
      title: r.title || null,
      chatType: r.chat_type || null,
      status: r.status || 'active',
      allowedAccounts: parseAllowedAccounts(r.allowed_accounts_json),
      allowedMediaTypes: r.allowed_media_types ? String(r.allowed_media_types) : null,
      addedAt: r.added_at || null,
    };
  });
}

export async function getRecipientChat(db, env, rawChatId) {
  await seedRecipientsIfNeeded(db, env);
  const clean = String(rawChatId || '').trim();
  if (!clean) return null;
  const r = await db
    .prepare(
      'SELECT chat_id, title, chat_type, status, allowed_accounts_json, added_at, thread_id, topic_title, allowed_media_types FROM recipient_chats WHERE chat_id = ? LIMIT 1'
    )
    .bind(clean)
    .first();
  if (!r) return null;
  const parsed = parseRecipientTarget(r.chat_id);
  const threadId = r.thread_id !== null && r.thread_id !== undefined ? Number(r.thread_id) : parsed.threadId;
  return {
    chatId: String(r.chat_id),
    rawChatId: parsed.chatId,
    threadId: threadId && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
    topicTitle: r.topic_title || null,
    title: r.title || null,
    chatType: r.chat_type || null,
    status: r.status || 'active',
    allowedAccounts: parseAllowedAccounts(r.allowed_accounts_json),
    allowedMediaTypes: r.allowed_media_types ? String(r.allowed_media_types) : null,
    addedAt: r.added_at || null,
  };
}

export async function updateRecipientChatMeta(
  db,
  rawChatId,
  { title = undefined, chatType = undefined, status = undefined, topicTitle = undefined } = {}
) {
  const clean = String(rawChatId || '').trim();
  const existing = await db
    .prepare('SELECT chat_id, title, chat_type, status, topic_title FROM recipient_chats WHERE chat_id = ? LIMIT 1')
    .bind(clean)
    .first();
  if (!existing) return { updated: false };

  const nextTitle = title === undefined ? existing.title : title || null;
  const nextChatType = chatType === undefined ? existing.chat_type : chatType || null;
  const nextStatus = status === undefined ? existing.status : status || 'active';
  const nextTopicTitle = topicTitle === undefined ? existing.topic_title : topicTitle || null;

  await db
    .prepare('UPDATE recipient_chats SET title = ?, chat_type = ?, status = ?, topic_title = ? WHERE chat_id = ?')
    .bind(nextTitle, nextChatType, nextStatus, nextTopicTitle, clean)
    .run();

  return { updated: true, chatId: clean, title: nextTitle, chatType: nextChatType, status: nextStatus, topicTitle: nextTopicTitle };
}

export async function setChatAllowedAccounts(db, env, rawChatId, allowedAccountKeysOrNull) {
  await seedRecipientsIfNeeded(db, env);
  const clean = String(rawChatId || '').trim();
  const existing = await db
    .prepare('SELECT chat_id FROM recipient_chats WHERE chat_id = ? LIMIT 1')
    .bind(clean)
    .first();
  if (!existing) return { updated: false, reason: 'not_found' };

  if (allowedAccountKeysOrNull === null) {
    await db
      .prepare('UPDATE recipient_chats SET allowed_accounts_json = NULL WHERE chat_id = ?')
      .bind(clean)
      .run();
    return { updated: true, chatId: clean, mode: 'all', allowedAccounts: null };
  }

  const normalized = parseAllowedAccounts(Array.isArray(allowedAccountKeysOrNull) ? allowedAccountKeysOrNull : []) || [];
  await db
    .prepare('UPDATE recipient_chats SET allowed_accounts_json = ? WHERE chat_id = ?')
    .bind(JSON.stringify(normalized), clean)
    .run();
  return {
    updated: true,
    chatId: clean,
    mode: normalized.length ? 'custom' : 'none',
    allowedAccounts: normalized,
  };
}

export async function toggleChatAllowedAccount(db, env, rawChatId, accountKeyOrUsername) {
  await seedRecipientsIfNeeded(db, env);
  await seedAccountsIfNeeded(db, env);
  const chat = await getRecipientChat(db, env, rawChatId);
  if (!chat) return { updated: false, reason: 'chat_not_found' };

  const monitored = await listMonitoredAccountsWithMeta(db, env);
  const monitoredKeys = monitored.map((a) => a.accountKey);
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  if (!key || !monitoredKeys.includes(key)) {
    return { updated: false, reason: 'account_not_found' };
  }

  if (chat.allowedAccounts === null) {
    // Smart Toggle: unchecking one account from All expands into all monitored accounts minus that one.
    const next = monitoredKeys.filter((k) => k !== key);
    await setChatAllowedAccounts(db, env, chat.chatId, next);
    return {
      updated: true,
      chatId: chat.chatId,
      accountKey: key,
      enabled: false,
      mode: next.length ? 'custom' : 'none',
      allowedAccounts: next,
    };
  }

  const set = new Set(chat.allowedAccounts);
  let enabled;
  if (set.has(key)) {
    set.delete(key);
    enabled = false;
  } else {
    set.add(key);
    enabled = true;
  }
  const next = Array.from(set);
  // Keep explicit custom array even when all current accounts are checked so newly /add'd accounts don't auto-leak.
  await setChatAllowedAccounts(db, env, chat.chatId, next);
  return {
    updated: true,
    chatId: chat.chatId,
    accountKey: key,
    enabled,
    mode: next.length ? 'custom' : 'none',
    allowedAccounts: next,
  };
}

export async function getRecipientsForAccount(db, env, accountKeyOrUsername) {
  const key = await resolveAccountKey(db, accountKeyOrUsername);
  const chats = await listRecipientChats(db, env, { includeDisabled: false });
  return chats
    .filter((c) => c.allowedAccounts === null || (key && c.allowedAccounts.includes(key)))
    .map((c) => c.chatId);
}

export async function getRecipientCountsByAccount(db, env) {
  const monitored = await listMonitoredAccountsWithMeta(db, env);
  const activeChats = await listRecipientChats(db, env, { includeDisabled: false });
  const byAccount = {};
  for (const acc of monitored) {
    byAccount[acc.accountKey] = activeChats.filter(
      (c) => c.allowedAccounts === null || c.allowedAccounts.includes(acc.accountKey)
    );
  }
  return { totalActiveChats: activeChats.length, byAccount };
}

export async function addRecipientChat(db, env, rawChatId, maxRecipients = 10, meta = {}) {
  const parsed = parseRecipientTarget(rawChatId);
  if (!parsed.valid) {
    return { added: false, reason: 'invalid', chatId: String(rawChatId || '').trim(), chats: await getEffectiveRecipients(db, env) };
  }
  const threadId = meta.threadId ? Number(meta.threadId) : parsed.threadId;
  const targetKey = formatRecipientTarget(parsed.chatId, threadId);

  await seedRecipientsIfNeeded(db, env);
  const current = await getEffectiveRecipients(db, env);
  if (current.includes(targetKey)) {
    return { added: false, reason: 'exists', chatId: targetKey, chats: current };
  }
  if (current.length >= maxRecipients) {
    return { added: false, reason: 'limit', chatId: targetKey, chats: current };
  }
  await db
    .prepare(
      `INSERT INTO recipient_chats (chat_id, title, chat_type, status, added_at, thread_id, topic_title)
       VALUES (?, ?, ?, 'active', ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         title = COALESCE(excluded.title, recipient_chats.title),
         chat_type = COALESCE(excluded.chat_type, recipient_chats.chat_type),
         thread_id = COALESCE(excluded.thread_id, recipient_chats.thread_id),
         topic_title = COALESCE(excluded.topic_title, recipient_chats.topic_title),
         status = 'active'`
    )
    .bind(targetKey, meta.title || null, meta.chatType || null, nowIso(), threadId || null, meta.topicTitle || null)
    .run();
  return { added: true, chatId: targetKey, chats: await getEffectiveRecipients(db, env) };
}

export async function removeRecipientChat(db, env, rawChatId) {
  const clean = String(rawChatId || '').trim();
  await seedRecipientsIfNeeded(db, env);
  const result = await db.prepare('DELETE FROM recipient_chats WHERE chat_id = ?').bind(clean).run();
  const removed = Number(result?.meta?.changes || 0) > 0;
  return { removed, chatId: clean, chats: await getEffectiveRecipients(db, env) };
}

export async function disableRecipientChat(db, chatId) {
  await db
    .prepare("UPDATE recipient_chats SET status = 'disabled' WHERE chat_id = ?")
    .bind(String(chatId))
    .run();
}
