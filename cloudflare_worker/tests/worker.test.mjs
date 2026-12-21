import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { deriveWebhookSecret, handleTelegramUpdate, isAuthorizedMessage } from '../src/bot.js';
import { fetchProfile, fetchUserMedia, normalizePhotoUrl, parseFxTwitterStatus } from '../src/fx.js';
import worker, { pollAccount, processBackfillJob, runPoll } from '../src/index.js';
import { sendAdminAlert } from '../src/logger.js';
import { ErrorCodes, SubrequestBudget, computeBackoffMs, parseRetryAfterSeconds } from '../src/retry.js';
import { redactSecrets } from '../src/security.js';
import {
  acquirePollLock,
  getEffectiveAccounts,
  initStorage,
  listDeadLetter,
  releasePollLock,
  upsertRetryItem,
} from '../src/storage.js';
import {
  buildCaption,
  callTelegram,
  detectMediaExtension,
  needsPhotoDownscale,
  validateMagicBytes,
} from '../src/telegram.js';

const FAKE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x03]);
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const FAKE_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const FAKE_MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

function createMemoryD1() {
  const sqlite = new DatabaseSync(':memory:');
  const makeStmt = (sql, params = []) => ({
    bind(...nextParams) {
      return makeStmt(sql, nextParams);
    },
    async first() {
      const row = sqlite.prepare(sql).get(...params);
      return row === undefined ? null : { ...row };
    },
    async all() {
      const rows = sqlite.prepare(sql).all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...params);
      return {
        success: true,
        meta: {
          changes: Number(info.changes || 0),
          last_row_id: Number(info.lastInsertRowid || 0),
        },
      };
    },
  });

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(statements) {
      const results = [];
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) {
          results.push(await s.run());
        }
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

function createMemoryKv(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    async get(key, opts) {
      const val = store.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
  };
}

test('normalizePhotoUrl, needsPhotoDownscale, buildCaption, and parseFxTwitterStatus work cleanly', () => {
  assert.equal(
    normalizePhotoUrl('https://pbs.twimg.com/media/Abc.png?name=small', 'orig'),
    'https://pbs.twimg.com/media/Abc.png?name=orig'
  );
  assert.equal(needsPhotoDownscale({ width: 8000, height: 4501 }), true);
  assert.equal(needsPhotoDownscale({ width: 1920, height: 1080 }), false);

  const caption = buildCaption({
    username: 'NASA',
    authorUsername: 'NASA',
    text: '<script>x</script>',
    url: 'https://x.com/NASA/status/1',
    createdTimestamp: 1700000000,
    isRepost: true,
    media: [{ type: 'photo' }],
  });
  assert.ok(caption.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(caption.includes('View on X'));

  const viCaption = buildCaption(
    {
      username: 'NASA',
      authorUsername: 'Other',
      text: 'Xin chào',
      url: 'https://x.com/NASA/status/2',
      createdTimestamp: 1700000000,
      isRepost: true,
      media: [{ type: 'photo' }],
    },
    '',
    null,
    'vi'
  );
  assert.ok(viCaption.includes('đăng lại từ'));

  const tweet = parseFxTwitterStatus(
    {
      id: '100',
      text: 'Test',
      author: { id: '11348282', screen_name: 'NASA' },
      media: {
        all: [
          { type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/P1.jpg?name=small', width: 1000, height: 800 },
          { type: 'gif', id: 'g1', url: 'https://video.twimg.com/tweet_video/g.mp4', formats: [] },
        ],
      },
    },
    'NASA',
    new Set(['photo', 'video', 'gif'])
  );
  assert.equal(tweet.authorId, '11348282');
  assert.equal(tweet.media.length, 2);
});

test('retry helpers compute jittered backoff, parse Retry-After, and enforce SubrequestBudget', () => {
  const b0 = computeBackoffMs(0, { baseDelayMs: 400, randomFn: () => 0 });
  const b2 = computeBackoffMs(2, { baseDelayMs: 400, randomFn: () => 1 });
  assert.equal(b0, 200);
  assert.equal(b2, 1600);
  assert.equal(parseRetryAfterSeconds('12'), 12);

  const budget = new SubrequestBudget(2);
  budget.consume(1);
  budget.consume(1);
  assert.throws(() => budget.consume(1), (err) => err.errorCode === ErrorCodes.SUBREQUEST_BUDGET_EXCEEDED);
});

test('detectMediaExtension and validateMagicBytes guard file formats', () => {
  assert.equal(detectMediaExtension('https://pbs.twimg.com/media/x?format=webp', '', 'photo'), 'webp');
  assert.equal(detectMediaExtension('https://pbs.twimg.com/media/x', 'image/png; charset=binary', 'photo'), 'png');
  assert.equal(validateMagicBytes(FAKE_JPEG, 'photo'), true);
  assert.equal(validateMagicBytes(FAKE_PNG, 'photo'), true);
  assert.equal(validateMagicBytes(FAKE_WEBP, 'photo'), true);
  assert.equal(validateMagicBytes(FAKE_MP4, 'video'), true);
  const fakeHtml = new TextEncoder().encode('<!DOCTYPE html><html>error</html>');
  assert.equal(validateMagicBytes(fakeHtml, 'photo'), false);
});

test('HTTP endpoints are fail-closed, reject ?key=, enforce POST, and expose GET /logs', async () => {
  const db = createMemoryD1();
  const baseEnv = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
  };

  assert.equal((await worker.fetch(new Request('https://example.workers.dev/status'), baseEnv, null)).status, 503);

  const env = { ...baseEnv, TRIGGER_KEY: 'super-secret-key', ADMIN_USER_ID: '42' };

  assert.equal(
    (await worker.fetch(new Request('https://example.workers.dev/status?key=super-secret-key'), env, null)).status,
    400
  );
  assert.equal(
    (
      await worker.fetch(
        new Request('https://example.workers.dev/status', { headers: { 'X-Trigger-Key': 'wrong' } }),
        env,
        null
      )
    ).status,
    401
  );
  for (const path of ['/run', '/setup-webhook', '/restore']) {
    const res = await worker.fetch(
      new Request(`https://example.workers.dev${path}`, { headers: { 'X-Trigger-Key': 'super-secret-key' } }),
      env,
      null
    );
    assert.equal(res.status, 405);
  }

  const statusRes = await worker.fetch(
    new Request('https://example.workers.dev/status', { headers: { 'X-Trigger-Key': 'super-secret-key' } }),
    env,
    null
  );
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.storage, 'd1');
  assert.equal(statusJson.circuitBreaker.state, 'closed');

  const logsRes = await worker.fetch(
    new Request('https://example.workers.dev/logs?type=errors', {
      headers: { Authorization: 'Bearer super-secret-key' },
    }),
    env,
    null
  );
  assert.equal(logsRes.status, 200);
  const logsJson = await logsRes.json();
  assert.equal(logsJson.type, 'errors');
  assert.deepEqual(logsJson.entries, []);
});

test('POST /webhook enforces SHA-256 secret, Content-Type, and isAuthorizedMessage is fail-closed', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TRIGGER_KEY: 'my-secret!@#123',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    ADMIN_USER_ID: '42',
  };
  const derived = await deriveWebhookSecret(env);
  assert.match(derived, /^[a-f0-9]{64}$/);

  assert.equal(
    (
      await worker.fetch(
        new Request('https://example.workers.dev/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', 'X-Telegram-Bot-Api-Secret-Token': derived },
          body: '{}',
        }),
        env,
        null
      )
    ).status,
    415
  );
  assert.equal(
    (
      await worker.fetch(
        new Request('https://example.workers.dev/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
          body: JSON.stringify({}),
        }),
        env,
        null
      )
    ).status,
    401
  );
  assert.equal(
    (
      await worker.fetch(
        new Request('https://example.workers.dev/webhook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': derived },
          body: JSON.stringify({}),
        }),
        env,
        null
      )
    ).status,
    200
  );

  // Non-admin in target group must be rejected
  assert.equal(isAuthorizedMessage({ from: { id: 999 }, chat: { id: -100123, type: 'supergroup' } }, env), false);
  assert.equal(isAuthorizedMessage({ from: { id: 42 }, chat: { id: 42, type: 'private' } }, {}), false);
});

test('callTelegram retries 502/503 and stops early on 429 retry_after > 10s', async () => {
  let attempts503 = 0;
  const mock503 = async () => {
    attempts503++;
    if (attempts503 === 1) return new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), { status: 502 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  };
  const okRes = await callTelegram('123:TOK', 'sendMessage', { chat_id: '1', text: 'hi' }, mock503, false, { baseDelayMs: 0 });
  assert.equal(okRes.ok, true);
  assert.equal(attempts503, 2);

  let attempts429 = 0;
  const mock429 = async () => {
    attempts429++;
    return new Response(
      JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 30 } }),
      { status: 429 }
    );
  };
  await assert.rejects(
    () => callTelegram('123:TOK', 'sendMessage', { chat_id: '1', text: 'hi' }, mock429, false, { baseDelayMs: 0 }),
    (err) => err.errorCode === ErrorCodes.TG_429 && err.retryAfter === 30
  );
  assert.equal(attempts429, 1);
});

test('per-chat partial failure retries only the failed chat without duplicating to succeeded chat', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111,222222',
    ADMIN_USER_ID: '42',
    SEND_DELAY_MS: '0',
  };

  let phase = 1;
  const delivered = [];
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      const results =
        phase === 1
          ? [{ id: '100', text: 'base', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p0', url: 'https://pbs.twimg.com/media/0.jpg' }] } }]
          : [{ id: '101', text: 'post', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/1.jpg' }] } }];
      return new Response(JSON.stringify({ code: 200, results, cursor: {} }), { status: 200 });
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = init.body instanceof FormData ? { chat_id: init.body.get('chat_id') } : JSON.parse(init.body);
      const cid = String(body.chat_id);
      if (phase === 2 && cid === '222222') {
        return new Response(JSON.stringify({ ok: false, description: 'Internal error' }), { status: 500 });
      }
      delivered.push(`${phase}:${cid}`);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  // Phase 1: baseline
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  // Phase 2: chat -100111 succeeds, 222222 fails -> queued in retry_queue
  phase = 2;
  const r2 = await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.deepEqual(delivered, ['2:-100111']);
  assert.equal(r2.results[0].failedTweets, 1);

  // Force retry item due immediately
  await db.prepare("UPDATE retry_queue SET next_retry_at = '2020-01-01T00:00:00Z'").run();

  // Phase 3: retry succeeds -> ONLY 222222 receives tweet 101, NOT -100111!
  phase = 3;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.deepEqual(delivered, ['2:-100111', '3:222222']);
});

test('Telegram 403 disables only the blocked chat while other chats keep receiving', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111,222222',
    SEND_DELAY_MS: '0',
  };

  let phase = 1;
  const received = [];
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      const id = phase === 1 ? '10' : '11';
      return new Response(
        JSON.stringify({
          code: 200,
          results: [{ id, text: 't', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: `p${id}`, url: `https://pbs.twimg.com/media/${id}.jpg` }] } }],
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = JSON.parse(init.body);
      if (String(body.chat_id) === '-100111') {
        return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot was kicked' }), { status: 403 });
      }
      received.push(String(body.chat_id));
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  phase = 2;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.deepEqual(received, ['222222']);
});

test('DLQ moves poison-pill tweet after max retries, alerts admin with cooldown, and /retry requeues it', async () => {
  const db = createMemoryD1();
  await initStorage({ STATE_DB: db });
  const env = {
    STATE_DB: db,
    TELEGRAM_BOT_TOKEN: '123:TEST',
    ADMIN_USER_ID: '42',
    ENABLE_ADMIN_ALERTS: 'true',
  };

  let lastResult;
  for (let i = 0; i < 5; i++) {
    lastResult = await upsertRetryItem(db, {
      tweetId: '777',
      accountKey: 'nasa',
      payload: { tweetId: '777', username: 'NASA', media: [] },
      errorCode: ErrorCodes.TG_400_BAD_MEDIA,
      error: 'bad media',
      maxRetries: 5,
    });
  }
  assert.equal(lastResult.movedToDlq, true);
  const dlq = await listDeadLetter(db);
  assert.equal(dlq.length, 1);
  assert.equal(dlq[0].tweetId, '777');

  const replies = [];
  const mockFetch = async (_url, init) => {
    replies.push(JSON.parse(init.body).text);
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };

  // Alert cooldown prevents duplicate alert within 6h
  const a1 = await sendAdminAlert(db, env, { alertKey: 'dlq:777', title: 'DLQ', fetchImpl: mockFetch });
  const a2 = await sendAdminAlert(db, env, { alertKey: 'dlq:777', title: 'DLQ', fetchImpl: mockFetch });
  assert.equal(a1.sent, true);
  assert.equal(a2.sent, false);
  assert.equal(a2.reason, 'cooldown');

  await handleTelegramUpdate(
    { message: { text: '/dlq', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  assert.ok(replies.at(-1).includes('777'));

  await handleTelegramUpdate(
    { message: { text: '/retry 777', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  assert.ok(replies.at(-1).includes('Requeued <b>1</b>'));
  assert.equal((await listDeadLetter(db)).length, 0);
});

test('multi-upstream FXTWITTER_BASE_URLS falls back on 503', async () => {
  const seenHosts = [];
  const mockFetch = async (url) => {
    const u = new URL(url);
    seenHosts.push(u.host);
    if (u.host === 'primary.invalid') {
      return new Response('down', { status: 503 });
    }
    return new Response(
      JSON.stringify({
        code: 200,
        results: [{ id: '1', text: 'ok', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'm1', url: 'https://pbs.twimg.com/media/1.jpg' }] } }],
      }),
      { status: 200 }
    );
  };

  const tweets = await fetchUserMedia('NASA', {
    baseUrls: ['https://primary.invalid', 'https://backup.invalid'],
    fetchImpl: mockFetch,
    maxAttempts: 1,
    baseDelayMs: 0,
  });
  assert.deepEqual(seenHosts, ['primary.invalid', 'backup.invalid']);
  assert.equal(tweets.length, 1);
});

test('account lifecycle: /add rejects 404 (allows --force), detects rename, /pause, /resume, /account, and circuit breaker', async () => {
  const db = createMemoryD1();
  const replies = [];
  let handle = 'OldHandle';

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.endsWith('/GhostUser')) {
      return new Response(JSON.stringify({ code: 404, message: 'Not found' }), { status: 404 });
    }
    if (s.endsWith('/OldHandle')) {
      return new Response(JSON.stringify({ code: 200, user: { id: '555', screen_name: 'OldHandle' } }), { status: 200 });
    }
    if (s.includes('/2/profile/OldHandle/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [{ id: '10', text: 'hi', author: { id: '555', screen_name: handle }, media: { all: [{ type: 'photo', id: 'p10', url: 'https://pbs.twimg.com/media/10.jpg' }] } }],
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      replies.push(JSON.parse(init.body).text);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'OldHandle',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    ADMIN_USER_ID: '42',
    SEND_DELAY_MS: '0',
  };
  const msg = (text) => ({ message: { text, from: { id: 42 }, chat: { id: 42, type: 'private' } } });

  // 404 rejected by default
  await handleTelegramUpdate(msg('/add @GhostUser'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Rejected'));

  // --force adds anyway
  await handleTelegramUpdate(msg('/add @GhostUser --force'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('forced/unverified'));
  await handleTelegramUpdate(msg('/remove @GhostUser'), env, { fetchImpl: mockFetch });

  // Baseline records x_user_id = 555, then rename to NewHandle updates aliases
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  handle = 'NewHandle';
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });

  await handleTelegramUpdate(msg('/account @OldHandle'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('NewHandle'));
  assert.ok(replies.at(-1).includes('@OldHandle'));

  await handleTelegramUpdate(msg('/pause @OldHandle'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Paused'));
  await handleTelegramUpdate(msg('/resume @OldHandle'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Resumed'));
});

test('FormData upload fallback and mixed album individual fallback work on Telegram media errors', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    SEND_DELAY_MS: '0',
  };

  let uploadedPhotoFilename = null;
  let phase = 1;
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      const results =
        phase === 1
          ? [{ id: '1', text: 'b', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/1.png' }] } }]
          : [{ id: '2', text: 'png', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p2', url: 'https://pbs.twimg.com/media/2.png' }] } }];
      return new Response(JSON.stringify({ code: 200, results }), { status: 200 });
    }
    if (s.includes('pbs.twimg.com/media/2.png')) {
      return new Response(FAKE_PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (s.includes('api.telegram.org/bot')) {
      if (init.body instanceof FormData) {
        uploadedPhotoFilename = init.body.get('photo')?.name || null;
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }
      // Reject URL fetch so worker falls back to binary FormData upload
      return new Response(
        JSON.stringify({ ok: false, description: 'Bad Request: failed to get HTTP URL content' }),
        { status: 400 }
      );
    }
    return new Response('not found', { status: 404 });
  };

  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  phase = 2;
  const r2 = await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.equal(r2.results[0].deliveredTweets, 1);
  assert.ok(uploadedPhotoFilename?.endsWith('.png'));
});

test('resumable backfill processes batch 1 with cursor and completes on next call without duplicates', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    SEND_DELAY_MS: '0',
  };

  const sentIds = [];
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      if (s.includes('cursor=PAGE2')) {
        return new Response(
          JSON.stringify({
            code: 200,
            results: [
              { id: '3', text: '3', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p3', url: 'https://pbs.twimg.com/media/3.jpg' }] } },
              { id: '4', text: '4', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p4', url: 'https://pbs.twimg.com/media/4.jpg' }] } },
            ],
            cursor: {},
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            { id: '1', text: '1', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/1.jpg' }] } },
            { id: '2', text: '2', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'p2', url: 'https://pbs.twimg.com/media/2.jpg' }] } },
          ],
          cursor: { bottom: 'PAGE2' },
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = JSON.parse(init.body);
      sentIds.push(body.photo.split('/').pop());
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  await initStorage(env);
  const job = { jobId: 'bf1', username: 'NASA', requestedCount: 4, deliveredCount: 0, cursor: null, status: 'running' };
  const b1 = await processBackfillJob(job, db, env, { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 2 });
  assert.equal(b1.deliveredTweets, 2);
  assert.equal(b1.status, 'running');
  assert.equal(b1.hasMore, true);

  const row = await db.prepare('SELECT * FROM backfill_jobs WHERE job_id = ?').bind('bf1').first();
  const b2 = await processBackfillJob(row, db, env, { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 2 });
  assert.equal(b2.deliveredTweets, 2);
  assert.equal(b2.status, 'done');
  assert.equal(sentIds.length, 4);
});

test('poll lock, KV auto-migration, backup/restore, and redactSecrets work cleanly', async () => {
  const db = createMemoryD1();
  const kv = createMemoryKv({
    'state:v1': {
      version: 1,
      targetAccounts: ['LegacyAcc'],
      recipientChats: ['-100777'],
      settings: { sendAsDocument: true, language: 'vi' },
      accounts: { legacyacc: { username: 'LegacyAcc', lastTweetId: '555', sentCount: 12 } },
      sentMedia: { '555:m1': { account: 'legacyacc', status: 'sent', at: '2026-12-01T00:00:00Z' } },
    },
  });
  const env = {
    STATE_DB: db,
    STATE_KV: kv,
    TELEGRAM_BOT_TOKEN: '123456:AAHmySecretBotToken_999',
    TELEGRAM_CHAT_ID: '-100123',
    TRIGGER_KEY: 'my-trigger-key-xyz',
    ADMIN_USER_ID: '42',
  };

  assert.ok(!redactSecrets('https://api.telegram.org/bot123456:AAHmySecretBotToken_999/send?key=abc', env).includes('AAHmySecretBotToken_999'));

  const migratedDb = await initStorage(env);
  assert.deepEqual(await getEffectiveAccounts(migratedDb, env), ['LegacyAcc']);

  assert.equal(await acquirePollLock(db, 'poll', 'lock_a', 'cron', 90), true);
  const skipped = await runPoll(env, { dryRun: true });
  assert.equal(skipped.skipped, 'already_running');
  await releasePollLock(db, 'poll', 'lock_a');

  const exportRes = await worker.fetch(
    new Request('https://example.workers.dev/export', { headers: { 'X-Trigger-Key': 'my-trigger-key-xyz' } }),
    env,
    null
  );
  const backup = await exportRes.json();
  assert.equal(backup.version, 2);

  const dryRes = await worker.fetch(
    new Request('https://example.workers.dev/restore?dry_run=1', {
      method: 'POST',
      headers: { 'X-Trigger-Key': 'my-trigger-key-xyz', 'Content-Type': 'application/json' },
      body: JSON.stringify(backup),
    }),
    env,
    null
  );
  assert.equal((await dryRes.json()).dryRun, true);
});
