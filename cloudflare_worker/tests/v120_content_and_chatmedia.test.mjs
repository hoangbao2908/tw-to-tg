import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { handleTelegramUpdate } from '../src/bot.js';
import { runPoll } from '../src/index.js';
import {
  DEFAULT_CONTENT_TYPES,
  VALID_CONTENT_TYPES,
  contentTypesToMask,
  maskToContentTypes,
  parseContentTypes,
} from '../src/providers/contract.js';
import { fetchUserMediaWithCursor, parseFxTwitterStatus } from '../src/providers/fxtwitter.js';
import { parseSyndicationTweet } from '../src/providers/syndication.js';
import { parseVxTwitterStatus } from '../src/providers/vxtwitter.js';
import {
  EXPECTED_SCHEMA_VERSION,
  ensureSchema,
  getDefaultMediaTypes,
  getPendingMediaByChat,
  initStorage,
  restoreBackup,
  setChatAllowedMediaTypes,
  setDefaultMediaTypes,
} from '../src/storage.js';
import { buildTextPostMessage, deliverTweet } from '../src/telegram.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');

function createMemoryD1(trackSql = null) {
  const sqlite = new DatabaseSync(':memory:');
  const makeStmt = (sql, params = []) => ({
    sql,
    bind(...nextParams) {
      return makeStmt(sql, nextParams);
    },
    async first() {
      if (trackSql) trackSql.push({ op: 'first', sql });
      const row = sqlite.prepare(sql).get(...params);
      return row === undefined ? null : { ...row };
    },
    async all() {
      if (trackSql) trackSql.push({ op: 'all', sql });
      return { results: sqlite.prepare(sql).all(...params).map((r) => ({ ...r })), success: true };
    },
    async run() {
      if (trackSql) trackSql.push({ op: 'run', sql });
      const info = sqlite.prepare(sql).run(...params);
      return {
        success: true,
        meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
      };
    },
  });
  return {
    sqlite,
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(statements) {
      if (trackSql) trackSql.push({ op: 'batch', count: statements.length });
      const results = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) results.push(await s.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

test('v1.2.0 defaults & bitmask helpers keep text/voice OFF by default', () => {
  assert.deepEqual(DEFAULT_CONTENT_TYPES, ['photo', 'video', 'gif']);
  assert.deepEqual(VALID_CONTENT_TYPES, ['photo', 'video', 'gif', 'voice', 'text']);
  assert.deepEqual([...parseContentTypes('')].sort(), ['gif', 'photo', 'video']);
  assert.deepEqual([...parseContentTypes('invalid,nope')].sort(), ['gif', 'photo', 'video']);
  assert.equal(contentTypesToMask(['photo', 'text']), 1 | 16);
  assert.deepEqual(maskToContentTypes(1 | 8 | 16), ['photo', 'voice', 'text']);
});

test('v1.2.0 hasAnyNativeMedia guard prevents filtered video tweet from becoming fake text post across all providers', () => {
  const allowed = new Set(['photo', 'text']);

  const fxVideo = {
    id: '101',
    text: 'Check this video!',
    author: { screen_name: 'Alice' },
    media: { videos: [{ id: 'v1', type: 'video', url: 'https://video.twimg.com/a.mp4' }] },
  };
  assert.equal(parseFxTwitterStatus(fxVideo, 'Alice', allowed), null);

  const vxVideo = {
    tweetID: '102',
    text: 'Video on vx',
    user_screen_name: 'Alice',
    media_extended: [{ id: 'v1', type: 'video', url: 'https://video.twimg.com/a.mp4' }],
  };
  assert.equal(parseVxTwitterStatus(vxVideo, 'Alice', allowed), null);

  const syndVideo = {
    id_str: '103',
    full_text: 'Video on synd',
    user: { screen_name: 'Alice' },
    mediaDetails: [{ id_str: 'v1', type: 'video', video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/a.mp4' }] } }],
  };
  assert.equal(parseSyndicationTweet(syndVideo, 'Alice', allowed), null);

  // Pure text tweet passes when text is enabled
  const fxText = { id: '104', text: 'Pure note', author: { screen_name: 'Alice' }, replying_to: 'Bob' };
  const parsedText = parseFxTwitterStatus(fxText, 'Alice', new Set(['text']));
  assert.equal(parsedText?.media?.[0]?.type, 'text');
  assert.equal(parsedText?.isReply, true);

  // Space / link-only voice card
  const fxSpace = {
    id: '105',
    text: 'Join https://x.com/i/spaces/1ABCdef',
    author: { screen_name: 'Alice' },
  };
  const parsedSpace = parseFxTwitterStatus(fxSpace, 'Alice', new Set(['voice', 'text']));
  assert.equal(parsedSpace?.media?.length, 1);
  assert.equal(parsedSpace?.media?.[0]?.type, 'voice');
  assert.equal(parsedSpace?.media?.[0]?.isLinkOnly, true);
});

test('v1.2.0 fxtwitter auto-switches to /statuses for text/voice and falls back to /media on 5xx', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/statuses')) return new Response('boom', { status: 502 });
    return Response.json({
      code: 200,
      results: [{ id: '200', text: 'media post', author: { screen_name: 'User' }, media: { photos: [{ id: 'p1', type: 'photo', url: 'https://pbs.twimg.com/media/abc.jpg' }] } }],
    });
  };
  const res = await fetchUserMediaWithCursor('User', {
    allowedTypes: new Set(['photo', 'text']),
    fetchImpl,
    maxAttempts: 1,
  });
  assert.ok(calls.some((u) => u.includes('/statuses')));
  assert.ok(calls.some((u) => u.includes('/media')));
  assert.equal(res.tweets.length, 1);
});

test('v1.2.0 telegram delivers text (<=4096 + spoiler) and Space link card with thread_id', async () => {
  const longText = 'A'.repeat(5000);
  const msg = buildTextPostMessage(
    { tweetId: '1', username: 'alice', authorUsername: 'alice', text: longText, url: 'https://x.com/alice/status/1', isSensitive: true },
    { language: 'en', sensitiveMode: 'on' }
  );
  assert.ok(msg.length <= 4096);
  assert.match(msg, /<tg-spoiler>/);

  const tgPayloads = [];
  const fetchImpl = async (url, init) => {
    if (String(url).includes('api.telegram.org')) {
      tgPayloads.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 10 } });
    }
    return new Response('ok', { status: 200 });
  };
  const tweet = {
    tweetId: '2',
    username: 'alice',
    authorUsername: 'alice',
    text: 'Live audio!',
    url: 'https://x.com/alice/status/2',
    media: [{ mediaId: 'voice', type: 'voice', url: 'https://x.com/i/spaces/1XYZ', isLinkOnly: true }],
  };
  const out = await deliverTweet(tweet, { '-100555_42': tweet.media }, { TELEGRAM_BOT_TOKEN: '123:T' }, {
    fetchImpl,
    sendDelayMs: 0,
    language: 'en',
  });
  assert.equal(out.deliveredByChat['-100555_42'].voice, 'link');
  assert.equal(tgPayloads[0].message_thread_id, 42);
  assert.equal(tgPayloads[0].reply_markup.inline_keyboard[0][0].url, 'https://x.com/i/spaces/1XYZ');
});

test('v1.2.0 Union Fetch & per-chat isolation + stateless 5-bit bitmask cm:* (0 writes on toggle, blocks mask=0, topic ID)', async () => {
  const trace = [];
  const db = createMemoryD1(trace);
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'Artist',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111_10,-100111_20',
    ADMIN_USER_ID: '42',
    INCLUDE_REPLIES: 'false',
  };
  await initStorage(env);
  await setChatAllowedMediaTypes(db, env, '-100111_10', ['photo', 'video', 'gif']);
  await setChatAllowedMediaTypes(db, env, '-100111_20', ['text', 'voice']);

  // Baseline first (insert account row since seedAccountsIfNeeded runs on first poll)
  await db
    .prepare(
      "INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, added_at) VALUES ('artist', 'Artist', 1, '100', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    )
    .run();
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('accounts_seeded', 'true', '2026-01-01T00:00:00Z')")
    .run();

  // Check getPendingMediaByChat isolation with chatMediaTypesMap
  const textTweet = { tweetId: '201', media: [{ mediaId: 'text', type: 'text', url: 'https://x.com/Artist/status/201' }] };
  const mapOut = await getPendingMediaByChat(db, textTweet, ['-100111_10', '-100111_20'], {
    chatMediaTypesMap: {
      '-100111_10': new Set(['photo', 'video', 'gif']),
      '-100111_20': new Set(['text', 'voice']),
    },
  });
  assert.equal(mapOut['-100111_10'], undefined);
  assert.equal(mapOut['-100111_20']?.length, 1);

  // Full poll: 1 timeline fetch delivers text ONLY to topic 20, skips reply tweet
  let timelineFetches = 0;
  const tgMsgs = [];
  const pollFetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      tgMsgs.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 99 } });
    }
    timelineFetches++;
    return Response.json({
      code: 200,
      results: [
        { id: '205', text: 'Should skip reply', author: { screen_name: 'Artist' }, replying_to: 'Someone' },
        { id: '204', text: 'Text post for topic 20', author: { screen_name: 'Artist' } },
      ],
    });
  };
  await runPoll(env, { source: 'manual', sendDelayMs: 0, fetchImpl: pollFetch });
  assert.equal(timelineFetches, 1);
  assert.equal(tgMsgs.length, 1);
  assert.equal(tgMsgs[0].message_thread_id, 20);
  assert.match(tgMsgs[0].text, /Text post for topic 20/);

  // Stateless bitmask callbacks with topic ID (-100111_20)
  const tgCb = async () => Response.json({ ok: true, result: {} });
  trace.length = 0;
  const toggleOut = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb1',
        data: 'cm:t:-100111_20:25', // photo(1) + voice(8) + text(16)
        from: { id: 42 },
        message: { message_id: 5, chat: { id: 42, type: 'private' } },
      },
    },
    env,
    { fetchImpl: tgCb }
  );
  assert.equal(toggleOut.action, 'cm:t');
  assert.equal(toggleOut.mask, 25);
  assert.equal(trace.filter((t) => t.op === 'run' || t.op === 'batch').length, 0, 'Toggle MUST do 0 D1 writes');

  // Save with mask=0 MUST be rejected
  const emptySave = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb2',
        data: 'cm:s:-100111_20:0',
        from: { id: 42 },
        message: { message_id: 5, chat: { id: 42, type: 'private' } },
      },
    },
    env,
    { fetchImpl: tgCb }
  );
  assert.equal(emptySave.ok, false);
  assert.equal(emptySave.reason, 'empty_mask');

  // Save valid mask=17 (photo + text)
  const saveOut = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb3',
        data: 'cm:s:-100111_20:17',
        from: { id: 42 },
        message: { message_id: 5, chat: { id: 42, type: 'private' } },
      },
    },
    env,
    { fetchImpl: tgCb }
  );
  assert.equal(saveOut.ok, true);
  assert.equal(saveOut.allowedMediaTypes, 'photo,text');

  // Inherit resets to NULL
  const inhOut = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb4',
        data: 'cm:i:-100111_20',
        from: { id: 42 },
        message: { message_id: 5, chat: { id: 42, type: 'private' } },
      },
    },
    env,
    { fetchImpl: tgCb }
  );
  assert.equal(inhOut.allowedMediaTypes, null);

  // /chatmedia default command
  const defRes = await setDefaultMediaTypes(db, 'photo,video,gif,text');
  assert.equal(defRes.updated, true);
  assert.deepEqual([...(await getDefaultMediaTypes(db, env))].sort(), ['gif', 'photo', 'text', 'video']);

  // Restore v1.1.x backup without include_replies / allowed_media_types succeeds with NULL defaults
  await restoreBackup(db, {
    version: 2,
    settings: [],
    accounts: [{ account_key: 'old', username: 'OldAcc' }],
    recipientChats: [{ chat_id: '-100999' }],
    sentMedia: [],
  });
  const sv = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
  assert.equal(sv?.value, EXPECTED_SCHEMA_VERSION);
  const oldChat = await db.prepare("SELECT allowed_media_types FROM recipient_chats WHERE chat_id = '-100999'").first();
  assert.equal(oldChat?.allowed_media_types, null);
});

test('v1.2.0 schema parity 0001 -> 0007 matches schema.sql', () => {
  const dbA = new DatabaseSync(':memory:');
  const dbB = new DatabaseSync(':memory:');
  dbA.exec(fs.readFileSync(path.join(WORKER_ROOT, 'schema.sql'), 'utf8'));
  for (const mig of [
    '0001_init.sql',
    '0002_topics_and_filters.sql',
    '0003_polling_scheduler.sql',
    '0004_adaptive_polling.sql',
    '0005_pending_hydration_and_providers.sql',
    '0006_backfill_ux_and_notify.sql',
    '0007_text_voice_and_chat_media_types.sql',
  ]) {
    dbB.exec(fs.readFileSync(path.join(WORKER_ROOT, 'migrations', mig), 'utf8'));
  }
  const tablesA = dbA.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const tablesB = dbB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  assert.deepEqual(tablesA, tablesB);
  for (const { name } of tablesA) {
    const colsA = dbA.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name).sort();
    const colsB = dbB.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name).sort();
    assert.deepEqual(colsA, colsB, `Mismatch on ${name}`);
  }
});
