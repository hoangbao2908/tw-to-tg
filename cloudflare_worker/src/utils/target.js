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
  for (const item of items) {
    const clean = cleanUsername(item);
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
  }
  return list;
}

export function parseRecipientTarget(raw) {
  const str = String(raw || '').trim();
  const match = /^(-?\d+)(?:_(\d+))?$/.exec(str);
  if (!match) return { targetKey: str, chatId: str, threadId: null, valid: false };
  const chatId = match[1];
  const threadId = match[2] ? Number(match[2]) : null;
  const targetKey = threadId !== null && Number.isFinite(threadId) && threadId > 0 ? `${chatId}_${threadId}` : chatId;
  return {
    targetKey,
    chatId,
    threadId: threadId !== null && Number.isFinite(threadId) && threadId > 0 ? threadId : null,
    valid: true,
  };
}

export function formatRecipientTarget(chatId, threadId = null) {
  const cid = String(chatId || '').trim();
  const tid = Number(threadId);
  if (Number.isInteger(tid) && tid > 0) return `${cid}_${tid}`;
  return cid;
}

export function parseChatIds(raw) {
  const seen = new Set();
  const list = [];
  const items = Array.isArray(raw) ? raw : String(raw || '').split(',');
  for (const part of items) {
    const parsed = parseRecipientTarget(part);
    if (!parsed.valid || seen.has(parsed.targetKey)) continue;
    seen.add(parsed.targetKey);
    list.push(parsed.targetKey);
  }
  return list;
}

export function parseKeywordList(raw) {
  if (raw === null || raw === undefined || raw === '') return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw.split(',');
    }
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set();
  const out = [];
  for (const item of parsed) {
    const kw = String(item || '').trim().toLowerCase();
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
  }
  return out;
}
