import { redactSecrets } from './security.js';
import { callTelegram, escapeHtml } from './telegram.js';

export function createLogger({ env = {}, runId = null, db = null } = {}) {
  const log = (level, component, message, fields = {}) => {
    const entry = {
      ts: new Date().toISOString(),
      level,
      runId: runId || null,
      component,
      message: redactSecrets(message, env),
      ...fields,
    };
    if (entry.reason !== undefined) {
      entry.reason = redactSecrets(entry.reason, env);
    }
    const line = JSON.stringify(entry);
    if (level === 'ERROR' || level === 'CRITICAL') {
      console.error(line);
    } else if (level === 'WARN') {
      console.warn(line);
    } else {
      console.log(line);
    }
    return entry;
  };

  const recordError = async ({
    component = 'worker',
    accountKey = null,
    tweetId = null,
    chatId = null,
    errorCode = 'UNKNOWN',
    reason = '',
  } = {}) => {
    const safeReason = redactSecrets(String(reason || '').slice(0, 500), env);
    log('ERROR', component, safeReason || errorCode, {
      account: accountKey,
      tweetId,
      chatId,
      errorCode,
      reason: safeReason,
    });
    if (!db) return;
    try {
      await db
        .prepare(
          `INSERT INTO error_logs (ts, run_id, component, account_key, tweet_id, chat_id, error_code, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          new Date().toISOString(),
          runId || null,
          String(component),
          accountKey ? String(accountKey).toLowerCase() : null,
          tweetId ? String(tweetId) : null,
          chatId ? String(chatId) : null,
          String(errorCode),
          safeReason
        )
        .run();
      await db
        .prepare(
          `DELETE FROM error_logs
           WHERE id NOT IN (SELECT id FROM error_logs ORDER BY id DESC LIMIT 500)`
        )
        .run();
    } catch (err) {
      console.error('Failed persisting error_log:', redactSecrets(err.message, env));
    }
  };

  return { log, recordError };
}

function firstAdminId(env) {
  return String(env?.ADMIN_USER_ID || '')
    .split(',')
    .map((s) => s.trim())
    .find(Boolean) || '';
}

export async function sendAdminAlert(
  db,
  env,
  { alertKey, title, detail = '', fetchImpl = fetch, cooldownHours = 6 } = {}
) {
  if (String(env?.ENABLE_ADMIN_ALERTS ?? 'true').trim().toLowerCase() === 'false') {
    return { sent: false, reason: 'disabled' };
  }
  const adminId = firstAdminId(env);
  if (!adminId || !env?.TELEGRAM_BOT_TOKEN) {
    return { sent: false, reason: 'no_admin_or_token' };
  }

  const now = new Date();
  const cooldownMs = Math.max(0, Number(cooldownHours) || 6) * 3600 * 1000;

  if (db && alertKey) {
    try {
      const row = await db
        .prepare('SELECT last_sent_at FROM alert_cooldowns WHERE alert_key = ?')
        .bind(String(alertKey))
        .first();
      if (row?.last_sent_at) {
        const lastMs = Date.parse(row.last_sent_at);
        if (Number.isFinite(lastMs) && now.getTime() - lastMs < cooldownMs) {
          return { sent: false, reason: 'cooldown' };
        }
      }
    } catch {
      // Proceed even if cooldown check fails on critical DB error
    }
  }

  const safeTitle = escapeHtml(redactSecrets(title, env));
  const safeDetail = detail ? `\n${escapeHtml(redactSecrets(String(detail).slice(0, 600), env))}` : '';
  const text = `🚨 <b>tw-to-tg Alert</b>\n<b>${safeTitle}</b>${safeDetail}`;

  try {
    await callTelegram(
      env.TELEGRAM_BOT_TOKEN,
      'sendMessage',
      {
        chat_id: adminId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      },
      fetchImpl,
      false,
      { maxAttempts: 2, timeoutMs: 10000 }
    );
    if (db && alertKey) {
      try {
        await db
          .prepare(
            `INSERT INTO alert_cooldowns (alert_key, last_sent_at)
             VALUES (?, ?)
             ON CONFLICT(alert_key) DO UPDATE SET last_sent_at = excluded.last_sent_at`
          )
          .bind(String(alertKey), now.toISOString())
          .run();
      } catch {
        // Ignore cooldown persistence error on critical DB alert
      }
    }
    return { sent: true };
  } catch (err) {
    console.error('Admin alert send failed:', redactSecrets(err.message, env));
    return { sent: false, reason: redactSecrets(err.message, env) };
  }
}
