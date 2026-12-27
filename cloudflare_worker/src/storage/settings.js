import {
  DEFAULT_CONTENT_TYPES,
  VALID_CONTENT_TYPES,
  parseContentTypes,
} from '../providers/contract.js';
import {
  DEFAULT_POLL_INTERVAL_SEC,
  clampPollIntervalSec,
} from '../scheduler.js';
import { parseTimezoneSpec, resolveEffectiveTimezoneSpec } from '../time.js';
import {
  normalizeLanguage,
  normalizeSensitiveMode,
} from './helpers.js';
import { getSetting, setSetting } from './schema.js';

export async function getEffectiveSendAsDocument(db, env) {
  const val = await getSetting(db, 'send_as_document');
  if (val === 'true') return true;
  if (val === 'false') return false;
  return String(env?.SEND_AS_DOCUMENT || 'false').toLowerCase() === 'true';
}

export async function setSendAsDocument(db, enabled) {
  await setSetting(db, 'send_as_document', enabled ? 'true' : 'false');
}

export async function getEffectiveLanguage(db, env) {
  const fromDb = normalizeLanguage(await getSetting(db, 'language'));
  if (fromDb) return fromDb;
  return normalizeLanguage(env?.BOT_LANGUAGE) || 'en';
}

export async function setLanguage(db, lang) {
  const normalized = normalizeLanguage(lang);
  if (!normalized) return null;
  await setSetting(db, 'language', normalized);
  return normalized;
}

export async function getEffectiveTimezone(db, env, lang = 'en') {
  const saved = db ? await getSetting(db, 'timezone') : null;
  return resolveEffectiveTimezoneSpec(saved, env?.BOT_TIMEZONE, lang);
}

export async function setTimezone(db, rawSpec) {
  const parsed = parseTimezoneSpec(rawSpec);
  if (!parsed.valid) return { ok: false };
  await setSetting(db, 'timezone', parsed.spec);
  return { ok: true, ...parsed };
}

export async function getGlobalPollIntervalSec(db, env) {
  if (db) {
    const raw = await getSetting(db, 'global_poll_interval_sec');
    if (raw !== null && raw !== undefined && raw !== '') {
      return clampPollIntervalSec(raw, DEFAULT_POLL_INTERVAL_SEC);
    }
  }
  return clampPollIntervalSec(env?.GLOBAL_POLL_INTERVAL_SEC, DEFAULT_POLL_INTERVAL_SEC);
}

export async function setGlobalPollIntervalSec(db, seconds) {
  const clamped = clampPollIntervalSec(seconds, DEFAULT_POLL_INTERVAL_SEC);
  await setSetting(db, 'global_poll_interval_sec', String(clamped));
  return clamped;
}

export function normalizeVideoUploadMode(raw) {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'best' || val === 'eco' || val === 'off') return val;
  return null;
}

export async function getEffectiveVideoConfig(db, env) {
  const dbMode = db ? normalizeVideoUploadMode(await getSetting(db, 'video_upload_mode')) : null;
  const envMode = normalizeVideoUploadMode(env?.VIDEO_UPLOAD_MODE);
  const mode = dbMode || envMode || 'best';

  const dbMaxRaw = db ? await getSetting(db, 'video_max_upload_mb') : null;
  const maxRaw = dbMaxRaw !== null && dbMaxRaw !== undefined && dbMaxRaw !== '' ? Number(dbMaxRaw) : Number(env?.MAX_VIDEO_UPLOAD_MB);
  const maxUploadMb = Number.isFinite(maxRaw) && maxRaw >= 20 ? Math.min(45, Math.floor(maxRaw)) : 40;

  const perRunRaw = Number(env?.MAX_LARGE_VIDEO_UPLOADS_PER_RUN);
  const maxLargeUploadsPerRun =
    Number.isFinite(perRunRaw) && perRunRaw >= 1 ? Math.min(2, Math.floor(perRunRaw)) : 1;

  return { mode, maxUploadMb, maxLargeUploadsPerRun };
}

export async function setVideoUploadMode(db, mode) {
  const normalized = normalizeVideoUploadMode(mode);
  if (!normalized) return null;
  await setSetting(db, 'video_upload_mode', normalized);
  return normalized;
}

export async function setVideoMaxUploadMb(db, mb) {
  const n = Number(mb);
  if (!Number.isFinite(n) || n < 20 || n > 45) return null;
  const clean = Math.floor(n);
  await setSetting(db, 'video_max_upload_mb', String(clean));
  return clean;
}

export async function getEffectiveWorkerPublicUrl(db, env) {
  const fromEnv = String(env?.WORKER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) return fromEnv;
  if (db) {
    const fromDb = String((await getSetting(db, 'worker_public_url')) || '').trim().replace(/\/+$/, '');
    if (fromDb && /^https?:\/\//i.test(fromDb)) return fromDb;
  }
  return '';
}

export async function setWorkerPublicUrl(db, origin) {
  const clean = String(origin || '').trim().replace(/\/+$/, '');
  if (!clean || !/^https?:\/\//i.test(clean)) return null;
  await setSetting(db, 'worker_public_url', clean);
  return clean;
}

export async function setGlobalSensitiveMode(db, mode) {
  const normalized = normalizeSensitiveMode(mode);
  if (!normalized) return null;
  await setSetting(db, 'sensitive_mode', normalized);
  return normalized;
}

export function normalizeContentTypeList(rawOrArray) {
  const validSet = new Set(VALID_CONTENT_TYPES);
  const items = Array.isArray(rawOrArray)
    ? rawOrArray
    : rawOrArray instanceof Set
      ? [...rawOrArray]
      : String(rawOrArray || '').split(',');
  const chosen = new Set();
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (validSet.has(clean)) chosen.add(clean);
  }
  return VALID_CONTENT_TYPES.filter((t) => chosen.has(t));
}

export async function getDefaultMediaTypes(db, env) {
  if (db) {
    const fromDb = await getSetting(db, 'default_media_types');
    if (fromDb) return parseContentTypes(fromDb, DEFAULT_CONTENT_TYPES);
  }
  return parseContentTypes(env?.MEDIA_TYPES, DEFAULT_CONTENT_TYPES);
}

export async function setDefaultMediaTypes(db, rawOrArray) {
  const normalized = normalizeContentTypeList(rawOrArray);
  if (!normalized.length) return { updated: false, reason: 'empty' };
  const csv = normalized.join(',');
  await setSetting(db, 'default_media_types', csv);
  return { updated: true, types: normalized, csv };
}
