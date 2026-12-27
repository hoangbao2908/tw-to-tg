import {
  cleanUsername,
  formatRecipientTarget,
  normUser,
  parseAccountList,
  parseChatIds,
  parseKeywordList,
  parseRecipientTarget,
} from '../utils/target.js';

export {
  cleanUsername,
  formatRecipientTarget,
  normUser,
  parseAccountList,
  parseChatIds,
  parseKeywordList,
  parseRecipientTarget,
};

const KV_STATE_KEY = 'state:v1';
const MAX_SENT_ENTRIES = 50000;
const EXPORT_DEFAULT_SENT_ENTRIES = 5000;
const ERROR_BACKOFF_MINUTES = [15, 60, 360, 1440]; // 15m -> 1h -> 6h -> 24h
const RETRY_BACKOFF_MINUTES = [5, 15, 30, 60, 120];

const initializedDbs = new WeakSet();
const D1_RAW = Symbol('d1_raw');

export function createTrackedD1(db, counter = { rowsWritten: 0, rowsRead: 0 }) {
  if (!db) return db;
  const raw = db[D1_RAW] || db;
  const recordMeta = (res) => {
    const meta = res?.meta;
    if (!meta) return;
    const rw = Number(meta.rows_written);
    if (Number.isFinite(rw) && rw > 0) counter.rowsWritten += rw;
    const rr = Number(meta.rows_read);
    if (Number.isFinite(rr) && rr > 0) counter.rowsRead += rr;
  };
  const wrapStmt = (stmt) =>
    new Proxy(stmt, {
      get(target, prop) {
        const val = target[prop];
        if (prop === 'bind') {
          return (...args) => wrapStmt(val.apply(target, args));
        }
        if (prop === 'run' || prop === 'first' || prop === 'all' || prop === 'raw') {
          return async (...args) => {
            const res = await val.apply(target, args);
            recordMeta(res);
            return res;
          };
        }
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === D1_RAW) return raw;
      const val = target[prop];
      if (prop === 'prepare') {
        return (...args) => wrapStmt(val.apply(target, args));
      }
      if (prop === 'batch') {
        return async (stmts) => {
          const results = await val.apply(target, [stmts]);
          if (Array.isArray(results)) {
            for (const r of results) recordMeta(r);
          }
          return results;
        };
      }
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

function nowIso() {
  return new Date().toISOString();
}

export function utcDayString(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcDayCutoff(days = 7, nowMs = Date.now()) {
  const safeDays = Math.max(1, Math.floor(Number(days) || 7));
  return utcDayString(nowMs - (safeDays - 1) * 86400 * 1000);
}

export function normalizeLanguage(raw) {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'en' || val === 'english') return 'en';
  if (val === 'vi' || val === 'vn' || val === 'vietnamese') return 'vi';
  return null;
}

export function normalizeSensitiveMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'off' || val === 'false' || val === '0' || val === 'none') return 'off';
  if (val === 'on' || val === 'true' || val === '1' || val === 'spoiler' || val === 'blur') return 'on';
  if (val === 'skip' || val === 'ignore' || val === 'drop' || val === 'hide') return 'skip';
  return null;
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseAllowedAccounts(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set();
  const list = [];
  for (const item of parsed) {
    const key = normUser(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    list.push(key);
  }
  return list;
}

async function runBatchChunked(db, stmts, chunkSize = 50) {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    if (chunk.length) {
      await db.batch(chunk);
    }
  }
}

export {
  KV_STATE_KEY,
  MAX_SENT_ENTRIES,
  EXPORT_DEFAULT_SENT_ENTRIES,
  ERROR_BACKOFF_MINUTES,
  RETRY_BACKOFF_MINUTES,
  initializedDbs,
  D1_RAW,
  nowIso,
  parseJsonArray,
  runBatchChunked,
};
