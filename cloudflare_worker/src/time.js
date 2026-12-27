export const TIMEZONE_PRESETS = Object.freeze([
  { label: '🇻🇳 GMT+7 (VN/TH)', spec: 'Asia/Ho_Chi_Minh' },
  { label: '🇸🇬 GMT+8 (SG/HK)', spec: 'Asia/Singapore' },
  { label: '🇯🇵 GMT+9 (JP/KR)', spec: 'Asia/Tokyo' },
  { label: '🌍 UTC+0', spec: 'UTC' },
  { label: '🇺🇸 GMT-5 (US East)', spec: 'America/New_York' },
]);

const OFFSET_RE = /^(?:UTC|GMT)?([+-])(\d{1,2})(?::?(\d{2}))?$/i;

function formatOffsetLabel(offsetMinutes) {
  if (offsetMinutes === 0) return 'UTC';
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return mm === 0 ? `GMT${sign}${hh}` : `GMT${sign}${hh}:${String(mm).padStart(2, '0')}`;
}

function getIanaShortLabel(ianaName, refDate = new Date()) {
  if (ianaName === 'UTC' || ianaName === 'Etc/UTC' || ianaName === 'GMT') return 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: ianaName,
      timeZoneName: 'shortOffset',
    }).formatToParts(refDate);
    const tzPart = parts.find((p) => p.type === 'timeZoneName')?.value;
    if (tzPart) {
      if (tzPart === 'GMT' || tzPart === 'UTC') return 'UTC';
      return tzPart.replace(/^UTC/i, 'GMT');
    }
  } catch {
    // ignore fallback below
  }
  return ianaName;
}

export function parseTimezoneSpec(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return { valid: false };

  const upper = clean.toUpperCase();
  if (upper === 'UTC' || upper === 'GMT' || upper === 'Z') {
    return { valid: true, spec: 'UTC', label: 'UTC', type: 'offset', offsetMinutes: 0 };
  }

  const m = OFFSET_RE.exec(clean);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    const hours = Number(m[2]);
    const mins = m[3] !== undefined ? Number(m[3]) : 0;
    if (!Number.isInteger(hours) || !Number.isInteger(mins) || mins < 0 || mins >= 60) {
      return { valid: false };
    }
    const total = sign * (hours * 60 + mins);
    if (total < -720 || total > 840) {
      return { valid: false };
    }
    const label = formatOffsetLabel(total);
    return { valid: true, spec: label, label, type: 'offset', offsetMinutes: total };
  }

  try {
    // Validate IANA timezone identifier via Intl
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return { valid: true, spec: clean, label: getIanaShortLabel(clean), type: 'iana' };
  } catch {
    return { valid: false };
  }
}

export function resolveEffectiveTimezoneSpec(savedTz, envTz, lang = 'en') {
  const p1 = parseTimezoneSpec(savedTz);
  if (p1.valid) return p1.spec;
  const p2 = parseTimezoneSpec(envTz);
  if (p2.valid) return p2.spec;
  return lang === 'vi' ? 'Asia/Ho_Chi_Minh' : 'UTC';
}

function toTimestampMs(isoOrMs) {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === '') return NaN;
  if (typeof isoOrMs === 'number') return Number.isFinite(isoOrMs) ? isoOrMs : NaN;
  const parsed = Date.parse(String(isoOrMs));
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function formatLocalTime(
  isoOrMs,
  tzSpec = 'UTC',
  { includeDate = false, includeSeconds = false, includeTzLabel = true } = {}
) {
  const ms = toTimestampMs(isoOrMs);
  if (!Number.isFinite(ms)) return '-';

  const parsedTz = parseTimezoneSpec(tzSpec);
  const eff = parsedTz.valid
    ? parsedTz
    : { valid: true, spec: 'UTC', label: 'UTC', type: 'offset', offsetMinutes: 0 };

  let day = '';
  let month = '';
  let hour = '';
  let minute = '';
  let second = '';
  let label = eff.label;

  if (eff.type === 'offset') {
    const shifted = new Date(ms + eff.offsetMinutes * 60 * 1000);
    day = String(shifted.getUTCDate()).padStart(2, '0');
    month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    hour = String(shifted.getUTCHours()).padStart(2, '0');
    minute = String(shifted.getUTCMinutes()).padStart(2, '0');
    second = String(shifted.getUTCSeconds()).padStart(2, '0');
  } else {
    const dt = new Date(ms);
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: eff.spec,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = fmt.formatToParts(dt);
    const get = (t) => parts.find((p) => p.type === t)?.value || '00';
    day = get('day');
    month = get('month');
    hour = get('hour');
    minute = get('minute');
    second = get('second');
    label = getIanaShortLabel(eff.spec, dt);
  }

  const timePart = includeSeconds ? `${hour}:${minute}:${second}` : `${hour}:${minute}`;
  const datePart = includeDate ? `${day}/${month} ` : '';
  return includeTzLabel ? `${datePart}${timePart} (${label})` : `${datePart}${timePart}`;
}

export function formatWaitAndLocalTime(targetIsoOrMs, tzSpec = 'UTC', lang = 'en', nowMs = Date.now()) {
  const targetMs = toTimestampMs(targetIsoOrMs);
  if (!Number.isFinite(targetMs)) return '';
  const remSec = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  const includeSeconds = remSec > 0 && remSec < 60;
  const includeDate = remSec >= 20 * 3600;
  const timeNoLabel = formatLocalTime(targetMs, tzSpec, {
    includeDate,
    includeSeconds,
    includeTzLabel: false,
  });
  const parsedTz = parseTimezoneSpec(tzSpec);
  const label = parsedTz.valid
    ? parsedTz.type === 'iana'
      ? getIanaShortLabel(parsedTz.spec, new Date(targetMs))
      : parsedTz.label
    : 'UTC';
  const localClock = `${timeNoLabel} ${label}`;

  if (lang === 'vi') {
    if (remSec < 60) return `~${remSec} giây (lúc ${localClock})`;
    if (remSec < 3600) return `~${Math.ceil(remSec / 60)} phút (lúc ${localClock})`;
    const h = Math.floor(remSec / 3600);
    const m = Math.ceil((remSec % 3600) / 60);
    return m > 0 && m < 60
      ? `~${h}g ${m}p (lúc ${localClock})`
      : `~${h + (m === 60 ? 1 : 0)} giờ (lúc ${localClock})`;
  }
  if (remSec < 60) return `~${remSec}s (at ${localClock})`;
  if (remSec < 3600) return `~${Math.ceil(remSec / 60)}m (at ${localClock})`;
  const h = Math.floor(remSec / 3600);
  const m = Math.ceil((remSec % 3600) / 60);
  return m > 0 && m < 60
    ? `~${h}h ${m}m (at ${localClock})`
    : `~${h + (m === 60 ? 1 : 0)}h (at ${localClock})`;
}

export function computeNextCronTickMs(cronTickMinutes = 5, nowMs = Date.now()) {
  const tickMin = Math.max(1, Number(cronTickMinutes) || 5);
  const tickMs = tickMin * 60 * 1000;
  return Math.ceil((nowMs + 1000) / tickMs) * tickMs;
}
