import {
  MAX_SENT_ENTRIES,
  normUser,
  nowIso,
  runBatchChunked,
} from './helpers.js';

export async function getTrackedMediaCount(db) {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM sent_media').first();
  return Number(row?.cnt || 0);
}

export async function getMediaStatus(db, tweetId, mediaId, chatId = null) {
  let row;
  if (chatId) {
    row = await db
      .prepare(
        `SELECT status FROM sent_media
         WHERE tweet_id = ? AND media_id = ? AND (chat_id = ? OR chat_id = '*')
         ORDER BY CASE WHEN chat_id = ? THEN 0 ELSE 1 END
         LIMIT 1`
      )
      .bind(String(tweetId), String(mediaId), String(chatId), String(chatId))
      .first();
  } else {
    row = await db
      .prepare('SELECT status FROM sent_media WHERE tweet_id = ? AND media_id = ? LIMIT 1')
      .bind(String(tweetId), String(mediaId))
      .first();
  }
  return row ? String(row.status) : null;
}

export async function isMediaSeen(db, tweetId, mediaId, chatId = null) {
  return (await getMediaStatus(db, tweetId, mediaId, chatId)) !== null;
}

export async function isTweetSeen(db, tweetId) {
  const row = await db
    .prepare('SELECT 1 AS hit FROM sent_media WHERE tweet_id = ? LIMIT 1')
    .bind(String(tweetId))
    .first();
  return Boolean(row);
}

export async function isMediaDelivered(db, tweetId, mediaId, chatId = null) {
  const status = await getMediaStatus(db, tweetId, mediaId, chatId);
  return status === 'sent' || status === 'link';
}

export async function getPendingMediaByChat(
  db,
  tweet,
  recipients,
  { mode = 'poll', includeBaseline = false, force = false, chatMediaTypesMap = null } = {}
) {
  const map = {};
  if (!recipients?.length || !tweet?.media?.length) return map;

  const getAllowedForChat = (cid) => {
    if (!chatMediaTypesMap) return null;
    const val = chatMediaTypesMap instanceof Map ? chatMediaTypesMap.get(cid) : chatMediaTypesMap[cid];
    return val instanceof Set ? val : null;
  };

  if (force && mode === 'backfill') {
    for (const cid of recipients) {
      const allowed = getAllowedForChat(cid);
      const filtered = allowed ? tweet.media.filter((m) => allowed.has(m.type)) : [...tweet.media];
      if (filtered.length) map[cid] = filtered;
    }
    return map;
  }

  const res = await db
    .prepare('SELECT media_id, chat_id, status FROM sent_media WHERE tweet_id = ?')
    .bind(String(tweet.tweetId))
    .all();

  const statusLookup = new Map();
  for (const r of res?.results || []) {
    statusLookup.set(`${r.media_id}|${r.chat_id}`, String(r.status));
  }

  for (const cid of recipients) {
    const allowed = getAllowedForChat(cid);
    const pending = [];
    for (const m of tweet.media) {
      if (allowed && !allowed.has(m.type)) continue;
      const exact = statusLookup.get(`${m.mediaId}|${cid}`);
      const wildcard = statusLookup.get(`${m.mediaId}|*`);
      if (mode === 'backfill' || includeBaseline) {
        // On backfill, check ONLY exact chat_id when concrete chat is targeted so legacy wildcard '*'
        // rows never permanently block concrete channels from backfilling missed media.
        const st = cid !== '*' ? exact || null : wildcard || null;
        if (st !== 'sent' && st !== 'link') pending.push(m);
      } else {
        const st = exact || wildcard || null;
        if (st === null) pending.push(m);
      }
    }
    if (pending.length) map[cid] = pending;
  }
  return map;
}

export async function markMedia(db, username, tweetId, mediaId, status = 'sent', chatId = '*') {
  await db
    .prepare(
      `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tweet_id, media_id, chat_id) DO UPDATE SET
         account_key = excluded.account_key,
         status = excluded.status,
         created_at = excluded.created_at`
    )
    .bind(String(tweetId), String(mediaId), String(chatId), normUser(username), status, nowIso())
    .run();
}

export async function markMediaBatch(db, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0;
  const ts = nowIso();
  const stmts = entries.map((e) =>
    db
      .prepare(
        `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(tweet_id, media_id, chat_id) DO UPDATE SET
           account_key = excluded.account_key,
           status = excluded.status,
           created_at = excluded.created_at`
      )
      .bind(
        String(e.tweetId),
        String(e.mediaId),
        String(e.chatId ?? '*'),
        normUser(e.username),
        String(e.status || 'sent'),
        ts
      )
  );
  await runBatchChunked(db, stmts, 50);
  return stmts.length;
}

export async function markBaseline(db, username, lastTweetId, mediaKeys) {
  const key = normUser(username);
  const ts = nowIso();
  const stmts = [
    db
      .prepare(
        `INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, last_success_at, last_error, last_error_code, sent_count, added_at)
         VALUES (?, ?, 1, ?, ?, ?, NULL, NULL, 0, ?)
         ON CONFLICT(account_key) DO UPDATE SET
           username = excluded.username,
           last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
           last_checked_at = excluded.last_checked_at,
           last_success_at = excluded.last_success_at,
           last_error = NULL,
           last_error_code = NULL`
      )
      .bind(key, username, lastTweetId ? String(lastTweetId) : null, ts, ts, ts),
  ];

  for (const [tweetId, mediaId] of mediaKeys) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
           VALUES (?, ?, '*', ?, 'baseline', ?)`
        )
        .bind(String(tweetId), String(mediaId), key, ts)
    );
  }
  await runBatchChunked(db, stmts);
}

export async function pruneSentMedia(db, maxEntries = MAX_SENT_ENTRIES) {
  const count = await getTrackedMediaCount(db);
  if (count <= maxEntries) return 0;
  const excess = count - maxEntries;
  const result = await db
    .prepare(
      `DELETE FROM sent_media
       WHERE rowid IN (
         SELECT rowid FROM sent_media
         WHERE tweet_id NOT IN (SELECT tweet_id FROM retry_queue)
           AND tweet_id NOT IN (SELECT tweet_id FROM dead_letter)
           AND tweet_id NOT IN (SELECT tweet_id FROM pending_tweets)
         ORDER BY created_at ASC
         LIMIT ?
       )`
    )
    .bind(excess)
    .run();
  return Number(result?.meta?.changes || 0);
}
