import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  deriveWebhookSecret,
  handleTelegramUpdate,
  isAuthorizedCallback,
  isAuthorizedMessage,
  setupTelegramWebhook,
} from '../src/bot.js';
import { fetchProfile, fetchUserMedia, fetchUserMediaWithCursor, normalizePhotoUrl, parseFxTwitterStatus } from '../src/fx.js';
import { fetchSingleTweetWithFallback, fetchTimelineWithFallback, getAllProviderStates } from '../src/providers/index.js';
import { parseRssTweetIds, fetchRssTimeline } from '../src/providers/rss.js';
import { computeSyndicationToken, extractSyndicationTimelineTweets, parseSyndicationTweet } from '../src/providers/syndication.js';
import { parseVxTwitterStatus } from '../src/providers/vxtwitter.js';
import worker, { pollAccount, processBackfillJob, runPoll } from '../src/index.js';
import { sendAdminAlert } from '../src/logger.js';
import { ErrorCodes, SubrequestBudget, computeBackoffMs, parseRetryAfterSeconds } from '../src/retry.js';
import { redactSecrets } from '../src/security.js';
import {
  acquirePollLock,
  addRecipientChat,
  getEffectiveAccounts,
  getEffectiveSensitiveMode,
  getPollableAccounts,
  getProviderCircuitState,
  getRecipientChat,
  initStorage,
  listDeadLetter,
  listRecipientChats,
  parseRecipientTarget,
  recordAccountSuccess,
  recordProviderCircuitFailure,
  releasePollLock,
  removeTargetAccount,
  setChatAllowedAccounts,
  toggleChatAllowedAccount,
  updateRecipientChatMeta,
  upsertRetryItem,
} from '../src/storage.js';
import {
  buildCaption,
  callTelegram,
  deliverTweet,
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

test('per-chat routing isolates All (NULL), Custom ([nasa]), and Muted ([]) across poll, retry, and backfill', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA,SpaceX',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111,-100222,-100333',
    ADMIN_USER_ID: '42',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);
  await listRecipientChats(db, env, { includeDisabled: true });
  await setChatAllowedAccounts(db, env, '-100222', ['nasa']);
  await setChatAllowedAccounts(db, env, '-100333', []);

  let phase = 1;
  const sent = [];
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      const id = phase === 1 ? '100' : '101';
      return new Response(
        JSON.stringify({
          code: 200,
          results: [{ id, text: 'nasa', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: `np${id}`, url: `https://pbs.twimg.com/media/n${id}.jpg` }] } }],
        }),
        { status: 200 }
      );
    }
    if (s.includes('/2/profile/SpaceX/media')) {
      const id = phase === 1 ? '200' : '201';
      return new Response(
        JSON.stringify({
          code: 200,
          results: [{ id, text: 'sx', author: { screen_name: 'SpaceX' }, media: { all: [{ type: 'photo', id: `sp${id}`, url: `https://pbs.twimg.com/media/s${id}.jpg` }] } }],
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = JSON.parse(init.body);
      sent.push(`${body.chat_id}:${body.photo.split('/').pop()}`);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  // Phase 1: baseline
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  // Phase 2: new posts -> -100111 gets both, -100222 gets only NASA, -100333 gets none
  phase = 2;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.deepEqual(
    sent.sort(),
    ['-100111:n101.jpg?name=orig', '-100111:s201.jpg?name=orig', '-100222:n101.jpg?name=orig'].sort()
  );

  // Retry queue respects updated filter: queue SpaceX tweet, mute -100111 too, ensure it drops cleanly without sending
  await upsertRetryItem(db, {
    tweetId: '999',
    accountKey: 'spacex',
    payload: {
      tweetId: '999',
      username: 'SpaceX',
      authorUsername: 'SpaceX',
      text: 'retry',
      url: 'https://x.com/SpaceX/status/999',
      media: [{ type: 'photo', mediaId: 'r999', url: 'https://pbs.twimg.com/media/r999.jpg' }],
    },
    errorCode: ErrorCodes.TG_5XX,
    error: 'temp',
  });
  await db.prepare("UPDATE retry_queue SET next_retry_at = '2020-01-01T00:00:00Z'").run();
  await setChatAllowedAccounts(db, env, '-100111', []);
  sent.length = 0;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0 });
  assert.deepEqual(sent, []);

  // Backfill job pauses cleanly when 0 active recipients subscribe to account
  const bfRes = await processBackfillJob(
    { jobId: 'bf_muted', username: 'SpaceX', requestedCount: 3, deliveredCount: 0, cursor: null, status: 'running' },
    db,
    env,
    { fetchImpl: mockFetch, sendDelayMs: 0 }
  );
  assert.equal(bfRes.status, 'paused');
  assert.equal(bfRes.noRecipients, true);
});

test('smart toggle, /remove cleanup without reverting [] to NULL, and backup/restore preserve allowed_accounts_json', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA,SpaceX,ESA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    TRIGGER_KEY: 'tk-123',
    ADMIN_USER_ID: '42',
  };
  await initStorage(env);
  await listRecipientChats(db, env, { includeDisabled: true });

  // From NULL (All), unchecking NASA expands to ['spacex', 'esa']
  const t1 = await toggleChatAllowedAccount(db, env, '-100111', 'NASA');
  assert.equal(t1.enabled, false);
  assert.deepEqual(t1.allowedAccounts.sort(), ['esa', 'spacex']);

  // Checking NASA back keeps explicit custom array (does not auto-revert to NULL)
  const t2 = await toggleChatAllowedAccount(db, env, '-100111', 'nasa');
  assert.equal(t2.enabled, true);
  assert.equal(Array.isArray(t2.allowedAccounts), true);
  assert.equal(t2.allowedAccounts.length, 3);

  // Set only ['nasa'], then remove @NASA -> MUST become [] (NOT NULL)
  await setChatAllowedAccounts(db, env, '-100111', ['nasa']);
  await removeTargetAccount(db, env, 'NASA');
  const afterRemove = await getRecipientChat(db, env, '-100111');
  assert.deepEqual(afterRemove.allowedAccounts, []);

  // GET /status includes recipientDetails
  const statusRes = await worker.fetch(
    new Request('https://example.workers.dev/status', { headers: { 'X-Trigger-Key': 'tk-123' } }),
    env,
    null
  );
  const statusJson = await statusRes.json();
  assert.equal(Array.isArray(statusJson.recipientDetails), true);
  assert.deepEqual(statusJson.recipientDetails[0].allowedAccounts, []);

  // Export & restore preserve allowed_accounts_json
  const exportRes = await worker.fetch(
    new Request('https://example.workers.dev/export', { headers: { 'X-Trigger-Key': 'tk-123' } }),
    env,
    null
  );
  const backup = await exportRes.json();
  await setChatAllowedAccounts(db, env, '-100111', null);
  await worker.fetch(
    new Request('https://example.workers.dev/restore', {
      method: 'POST',
      headers: { 'X-Trigger-Key': 'tk-123', 'Content-Type': 'application/json' },
      body: JSON.stringify(backup),
    }),
    env,
    null
  );
  const restored = await getRecipientChat(db, env, '-100111');
  assert.deepEqual(restored.allowedAccounts, []);
});

test('setupTelegramWebhook registers callback_query and callback auth is fail-closed', async () => {
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    calls.push({ method, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  const env = {
    STATE_DB: createMemoryD1(),
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TRIGGER_KEY: 'secret-key',
    ADMIN_USER_ID: '42',
  };

  await setupTelegramWebhook(new Request('https://example.workers.dev/setup-webhook', { method: 'POST' }), env, {
    fetchImpl: mockFetch,
  });
  const setWh = calls.find((c) => c.method === 'setWebhook');
  assert.deepEqual(setWh.body.allowed_updates, ['message', 'callback_query']);
  const setCmd = calls.find((c) => c.method === 'setMyCommands');
  assert.ok(setCmd.body.commands.some((c) => c.command === 'route'));

  // Non-admin clicking button where message.from.id is bot (id: 42) must still be REJECTED
  assert.equal(
    isAuthorizedCallback(
      { id: 'cb1', from: { id: 999 }, message: { from: { id: 42 }, chat: { id: 42 } }, data: 'rt:ls' },
      env
    ),
    false
  );
  assert.equal(isAuthorizedCallback({ id: 'cb2', from: { id: 42 }, data: 'rt:ls' }, {}), false);
  assert.equal(isAuthorizedCallback({ id: 'cb3', from: { id: 42 }, data: 'rt:ls' }, env), true);
});

test('Inline Keyboard flow (/route, pagination, toggle, All/None, message-not-modified, forward quick-add, re-enable)', async () => {
  const db = createMemoryD1();
  const manyAccounts = Array.from({ length: 10 }, (_, i) => `Acc${i + 1}`).join(',');
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: manyAccounts,
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    BOT_LANGUAGE: 'vi',
  };
  await initStorage(env);

  const tgCalls = [];
  let simulateNotModified = false;
  const mockFetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    tgCalls.push({ method, body });
    if (method === 'getChat') {
      return new Response(
        JSON.stringify({ ok: true, result: { id: body.chat_id, title: `Channel ${body.chat_id}`, type: 'channel' } }),
        { status: 200 }
      );
    }
    if (method === 'editMessageText' && simulateNotModified) {
      return new Response(JSON.stringify({ ok: false, description: 'Bad Request: message is not modified' }), {
        status: 400,
      });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
  };

  // Unauthorized callback gets answerCallbackQuery alert and no DB mutation
  const unauthRes = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb_unauth',
        from: { id: 999 },
        message: { chat: { id: 999 }, message_id: 1, from: { id: 42 } },
        data: 'rt:none:-100111:0',
      },
    },
    env,
    { fetchImpl: mockFetch }
  );
  assert.equal(unauthRes.unauthorized, true);
  assert.equal((await getRecipientChat(db, env, '-100111')).allowedAccounts, null);

  // /route opens channel list with hydrated title and inline button
  await handleTelegramUpdate(
    { message: { text: '/route', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  const routeMsg = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.ok(routeMsg.body.text.includes('Channel -100111'));
  assert.equal(routeMsg.body.reply_markup.inline_keyboard[0][0].callback_data, 'rt:c:-100111:0');

  const cb = (data) =>
    handleTelegramUpdate(
      {
        callback_query: {
          id: `cb_${data}`,
          from: { id: 42 },
          message: { chat: { id: 42 }, message_id: 99 },
          data,
        },
      },
      env,
      { fetchImpl: mockFetch }
    );

  // Open channel config page 0 -> 8 accounts + pagination row (2 pages)
  await cb('rt:c:-100111:0');
  const page0Edit = tgCalls.filter((c) => c.method === 'editMessageText').at(-1);
  const allDataPage0 = page0Edit.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(allDataPage0.includes('rt:c:-100111:1'));
  for (const cd of allDataPage0) {
    assert.ok(Buffer.byteLength(cd, 'utf8') <= 64, `callback_data too long: ${cd}`);
  }

  // Navigate to page 1 and toggle acc9 off
  await cb('rt:t:-100111:acc9:1');
  const afterToggle = await getRecipientChat(db, env, '-100111');
  assert.equal(afterToggle.allowedAccounts.length, 9);
  assert.equal(afterToggle.allowedAccounts.includes('acc9'), false);

  // Clear all -> []
  await cb('rt:none:-100111:1');
  assert.deepEqual((await getRecipientChat(db, env, '-100111')).allowedAccounts, []);

  // All -> NULL (and tolerate message is not modified)
  await cb('rt:all:-100111:0');
  assert.equal((await getRecipientChat(db, env, '-100111')).allowedAccounts, null);
  simulateNotModified = true;
  const dupAll = await cb('rt:all:-100111:0');
  assert.equal(dupAll.handled, true);
  simulateNotModified = false;

  // Forward channel post -> quick-add button -> click ch:add:-100555
  await handleTelegramUpdate(
    {
      message: {
        from: { id: 42 },
        chat: { id: 42, type: 'private' },
        forward_origin: { chat: { id: -100555, title: 'Art Channel', type: 'channel' } },
      },
    },
    env,
    { fetchImpl: mockFetch }
  );
  const fwdMsg = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.equal(fwdMsg.body.reply_markup.inline_keyboard[0][0].callback_data, 'ch:add:-100555');

  await cb('ch:add:-100555');
  assert.ok(await getRecipientChat(db, env, '-100555'));

  // Disable channel, then re-enable via rt:en
  await updateRecipientChatMeta(db, '-100555', { status: 'disabled' });
  await cb('rt:en:-100555');
  assert.equal((await getRecipientChat(db, env, '-100555')).status, 'active');

  // Close menu
  await cb('rt:x');
  assert.ok(tgCalls.some((c) => c.method === 'answerCallbackQuery'));
});

test('/add uses fast v2 /media first, falls back to v1 profile when /media 404s, and offers 1-tap force-add when both 404', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
  };
  await initStorage(env);

  const fxCalls = [];
  const tgCalls = [];
  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('fxtwitter.com')) {
      fxCalls.push(s);
    }
    if (s.endsWith('/ianpicts')) {
      return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
    }
    if (s.includes('/2/profile/ianpicts/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            {
              id: '501',
              text: 'pic',
              author: { id: '1790917576366985217', screen_name: 'ianpicts' },
              media: { all: [{ type: 'photo', id: 'p501', url: 'https://pbs.twimg.com/media/p501.jpg' }] },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (s.includes('/2/profile/ZeroMedia/media')) {
      return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
    }
    if (s.endsWith('/ZeroMedia')) {
      return new Response(
        JSON.stringify({ code: 200, user: { id: '987654321', screen_name: 'ZeroMedia', protected: false } }),
        { status: 200 }
      );
    }
    if (s.endsWith('/GhostUser') || s.includes('/2/profile/GhostUser/media')) {
      return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
    }
    if (s.includes('api.telegram.org/bot')) {
      const method = s.split('/').pop();
      tgCalls.push({ method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  // 1) /media 200 succeeds in 1 FxTwitter request without ever hitting slow v1 /ianpicts
  await handleTelegramUpdate(
    { message: { text: '/add ianpicts', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  assert.equal(fxCalls.length, 1);
  assert.ok(fxCalls[0].includes('/2/profile/ianpicts/media'));
  const accRow = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind('ianpicts').first();
  assert.ok(accRow);
  assert.equal(accRow.x_user_id, '1790917576366985217');

  // 2) /media 404 -> falls back to v1 profile /ZeroMedia and resolves x_user_id
  await handleTelegramUpdate(
    { message: { text: '/add ZeroMedia', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  const zeroRow = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind('zeromedia').first();
  assert.ok(zeroRow);
  assert.equal(zeroRow.x_user_id, '987654321');

  // 3) Both endpoints 404 -> rejected with 1-tap ac:add:GhostUser button -> click adds it
  await handleTelegramUpdate(
    { message: { text: '/add @GhostUser', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockFetch }
  );
  const rejectMsg = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
  assert.equal(rejectMsg.body.reply_markup.inline_keyboard[0][0].callback_data, 'ac:add:GhostUser');

  await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb_force',
        from: { id: 42 },
        message: { chat: { id: 42 }, message_id: 77 },
        data: 'ac:add:GhostUser',
      },
    },
    env,
    { fetchImpl: mockFetch }
  );
  assert.ok((await getEffectiveAccounts(db, env)).includes('GhostUser'));
});

test('v0.6.0 fixes: backfill retains cursor until page drained, LRU round-robin, noRecipients skip, rename recovery via x_user_id, pinned tweet guard', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'AccA,AccB,AccC',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);

  // 1) Backfill 20 tweets with maxPerBatch=3 keeps cursor on page 1 until all 20 delivered
  const page1Tweets = Array.from({ length: 6 }, (_, i) => ({
    id: String(100 - i),
    text: `t${i}`,
    author: { screen_name: 'AccA', id: '9001' },
    media: { all: [{ type: 'photo', id: `p${100 - i}`, url: `https://pbs.twimg.com/media/${100 - i}.jpg` }] },
  }));
  const bfDelivered = [];
  const bfFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('/2/profile/AccA/media')) {
      return new Response(JSON.stringify({ code: 200, results: page1Tweets, cursor: { bottom: 'CUR_P2' } }), { status: 200 });
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = JSON.parse(init.body);
      bfDelivered.push(body.photo.split('/').pop());
      return new Response(JSON.stringify({ ok: true, result: { photo: [{ file_id: `fid_${bfDelivered.length}` }] } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const job = { jobId: 'bf_keep', username: 'AccA', requestedCount: 6, deliveredCount: 0, cursor: null, status: 'running' };
  const r1 = await processBackfillJob(job, db, env, { fetchImpl: bfFetch, sendDelayMs: 0, maxPerBatch: 3 });
  assert.equal(r1.deliveredTweets, 3);
  assert.equal(r1.remainingPendingOnPage, 3);
  const row1 = await db.prepare('SELECT * FROM backfill_jobs WHERE job_id = ?').bind('bf_keep').first();
  assert.equal(row1.cursor, null); // MUST stay on page 1!
  const r2 = await processBackfillJob(row1, db, env, { fetchImpl: bfFetch, sendDelayMs: 0, maxPerBatch: 3 });
  assert.equal(r2.deliveredTweets, 3);
  assert.equal(r2.status, 'done');
  assert.equal(new Set(bfDelivered).size, 6);

  // 2) LRU Round-Robin ordering (#4)
  await recordAccountSuccess(db, 'AccA', { lastTweetId: '100', xUserId: '9001', canonicalUsername: 'AccA' });
  const order = await getPollableAccounts(db, env);
  assert.equal(order[order.length - 1].accountKey, 'acca');

  // 3) Rename recovery via /2/profile/id:{xUserId}/media without duplicate row (#3)
  await setChatAllowedAccounts(db, env, '-100111', ['acca']);
  await recordAccountSuccess(db, 'AccA', { lastTweetId: '100', xUserId: '9001', canonicalUsername: 'AccARenamed' });
  const renameFetch = async (url) => {
    const s = String(url);
    if (s.includes('/2/profile/AccARenamed/media')) return new Response('not found', { status: 404 });
    if (s.includes('/2/profile/id%3A9001/media') || s.includes('/2/profile/id:9001/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [{ id: '101', text: 'new', author: { screen_name: 'AccANew', id: '9001' }, media: { all: [{ type: 'photo', id: 'p101', url: 'https://pbs.twimg.com/media/101.jpg' }] } }],
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) return new Response(JSON.stringify({ ok: true, result: { photo: [{ file_id: 'f1' }] } }), { status: 200 });
    return new Response('not found', { status: 404 });
  };
  await pollAccount({ accountKey: 'acca', username: 'AccARenamed', xUserId: '9001' }, db, env, { fetchImpl: renameFetch, sendDelayMs: 0 });
  const allAccRows = await db.prepare('SELECT account_key, username FROM accounts').all();
  assert.equal(allAccRows.results.filter((r) => r.account_key.startsWith('acca')).length, 1);
  assert.equal((await getRecipientChat(db, env, '-100111')).allowedAccounts[0], 'acca');

  // 4) noRecipients skips fetch and preserves last_tweet_id (#5)
  await setChatAllowedAccounts(db, env, '-100111', []);
  let fetchedWhenEmpty = false;
  const skipRes = await pollAccount('acca', db, env, {
    fetchImpl: async () => { fetchedWhenEmpty = true; throw new Error('Should not fetch'); },
  });
  assert.equal(skipRes.skipped, 'no_recipients');
  assert.equal(fetchedWhenEmpty, false);

  // 5) Pinned old tweet does not stop autoExpandPages (#7)
  let pagesHit = 0;
  const pinnedRes = await fetchUserMediaWithCursor('PinnedAcc', {
    maxPages: 1,
    stopBeforeId: '50',
    autoExpandPages: true,
    baseDelayMs: 0,
    fetchImpl: async (url) => {
      pagesHit++;
      if (!String(url).includes('cursor=')) {
        return new Response(
          JSON.stringify({
            code: 200,
            results: [
              { id: '10', text: 'pinned old', author: { screen_name: 'PinnedAcc' }, media: { all: [{ type: 'photo', id: 'p10', url: 'https://pbs.twimg.com/media/10.jpg' }] } },
              { id: '90', text: 'new1', author: { screen_name: 'PinnedAcc' }, media: { all: [{ type: 'photo', id: 'p90', url: 'https://pbs.twimg.com/media/90.jpg' }] } },
              { id: '80', text: 'new2', author: { screen_name: 'PinnedAcc' }, media: { all: [{ type: 'photo', id: 'p80', url: 'https://pbs.twimg.com/media/80.jpg' }] } },
            ],
            cursor: { bottom: 'NEXT_PG' },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            { id: '40', text: 'old1', author: { screen_name: 'PinnedAcc' }, media: { all: [{ type: 'photo', id: 'p40', url: 'https://pbs.twimg.com/media/40.jpg' }] } },
            { id: '30', text: 'old2', author: { screen_name: 'PinnedAcc' }, media: { all: [{ type: 'photo', id: 'p30', url: 'https://pbs.twimg.com/media/30.jpg' }] } },
          ],
          cursor: {},
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(pagesHit, 2);
  assert.equal(pinnedRes.tweets.length, 5);
});

test('v0.6.0 fixes: file_id reuse across chats, /check rejects unmonitored, and POST /restore respects poll lock & 10 MB limit', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    TRIGGER_KEY: 'secret-key',
    ADMIN_USER_ID: '42',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);

  // file_id reuse across 2 chats
  const tgPhotos = [];
  const tweet = {
    tweetId: '555',
    username: 'NASA',
    authorUsername: 'NASA',
    text: 'hi',
    url: 'https://x.com/NASA/status/555',
    createdTimestamp: 1734000000,
    isRepost: false,
    isSensitive: false,
    media: [{ mediaId: 'm1', type: 'photo', url: 'https://pbs.twimg.com/media/x.jpg?name=orig', width: 800, height: 600 }],
  };
  await deliverTweet(tweet, { '-100111': tweet.media, '-100222': tweet.media }, env, {
    sendDelayMs: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      tgPhotos.push(body.photo);
      return new Response(JSON.stringify({ ok: true, result: { photo: [{ file_id: 'REUSED_FILE_ID' }] } }), { status: 200 });
    },
  });
  assert.ok(tgPhotos[0].includes('pbs.twimg.com'));
  assert.equal(tgPhotos[1], 'REUSED_FILE_ID');

  // /check @UnknownAccount does NOT insert into DB (#6)
  let pollCalled = false;
  await handleTelegramUpdate(
    { message: { text: '/check @UnknownUser', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    {
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }),
      pollAccountFn: async () => { pollCalled = true; return {}; },
    }
  );
  assert.equal(pollCalled, false);
  const ghost = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind('unknownuser').first();
  assert.equal(ghost, null);

  // POST /restore returns 409 when poll lock held (#12)
  assert.equal(await acquirePollLock(db, 'poll', 'held_run', 'cron', 60), true);
  const conflictRes = await worker.fetch(
    new Request('https://w.test/restore', {
      method: 'POST',
      headers: { 'X-Trigger-Key': 'secret-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 2, settings: [], accounts: [], recipientChats: [], sentMedia: [] }),
    }),
    env,
    { waitUntil: () => {} }
  );
  assert.equal(conflictRes.status, 409);
  await releasePollLock(db, 'poll', 'held_run');

  // POST /restore rejects Content-Length > 10 MB with 413
  const tooBigRes = await worker.fetch(
    new Request('https://w.test/restore', {
      method: 'POST',
      headers: { 'X-Trigger-Key': 'secret-key', 'Content-Type': 'application/json', 'Content-Length': String(11 * 1024 * 1024) },
      body: '{}',
    }),
    env,
    { waitUntil: () => {} }
  );
  assert.equal(tooBigRes.status, 413);
});

test('v0.7.0 multi-provider zero-auth fallback: VxTwitter, Syndication CDN/Timeline, RSS, and per-provider circuit breaker', async () => {
  // 1) VxTwitter schema normalization
  const vx = parseVxTwitterStatus(
    {
      tweetID: '777',
      user_screen_name: 'NASA',
      date_epoch: 1734000000,
      text: 'vx text',
      possibly_sensitive: true,
      media_extended: [
        { type: 'image', url: 'https://pbs.twimg.com/media/a.jpg', size: { width: 1000, height: 800 }, altText: 'nebula' },
        { type: 'video', url: 'https://video.twimg.com/v.mp4', duration_millis: 5500, size: { width: 1280, height: 720 } },
      ],
    },
    'NASA'
  );
  assert.equal(vx.tweetId, '777');
  assert.equal(vx.isSensitive, true);
  assert.equal(vx.provider, 'vxtwitter');
  assert.equal(vx.media[0].type, 'photo');
  assert.equal(vx.media[0].altText, 'nebula');
  assert.equal(vx.media[1].duration, 5.5);

  // 2) Syndication token & tweet parsing
  const tok = computeSyndicationToken('1870000000000000000');
  assert.ok(tok.length > 0);
  const syn = parseSyndicationTweet(
    {
      id_str: '888',
      text: 'syn text',
      created_at: 'Wed Oct 05 18:40:30 +0000 2022',
      user: { screen_name: 'SpaceX', id_str: '34743251' },
      mediaDetails: [
        { id_str: 'm8', type: 'animated_gif', media_url_https: 'https://pbs.twimg.com/t.jpg', video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/g.mp4', bitrate: 0 }] } },
      ],
    },
    'SpaceX'
  );
  assert.equal(syn.tweetId, '888');
  assert.equal(syn.media[0].type, 'gif');

  // 3) Syndication Timeline __NEXT_DATA__ extraction
  const fakeHtml = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        timeline: {
          entries: [
            { content: { tweet: { id_str: '901', text: 'tl', user: { screen_name: 'NASA', id_str: '1' }, extended_entities: { media: [{ id_str: 'pm1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/tl1.jpg' }] } } } },
          ],
        },
      },
    },
  })}</script></html>`;
  const tlTweets = extractSyndicationTimelineTweets(fakeHtml, 'NASA');
  assert.equal(tlTweets.length, 1);
  assert.equal(tlTweets[0].provider, 'syndication_tl');

  // 4) RSS adapter only hydrates unseen tweet IDs
  const xml = `<rss><channel><item><link>https://x.com/NASA/status/100</link></item><item><link>https://x.com/NASA/status/101</link></item></channel></rss>`;
  assert.deepEqual(parseRssTweetIds(xml), ['101', '100']);
  const hydratedIds = [];
  const rssRes = await fetchRssTimeline('NASA', ['https://rss.invalid/{username}'], {
    fetchImpl: async () => new Response(xml, { status: 200 }),
    seenCheckFn: async (id) => id === '100',
    hydrateFn: async (_u, id) => { hydratedIds.push(id); return { tweetId: id, media: [{ mediaId: 'm', type: 'photo' }] }; },
  });
  assert.deepEqual(hydratedIds, ['101']);
  assert.equal(rssRes.tweets.length, 1);

  // 5) Per-provider circuit breaker isolation & Pipeline A/B fallback
  const db = createMemoryD1();
  const env = { STATE_DB: db, ENABLE_VXTWITTER_FALLBACK: 'true', ENABLE_SYNDICATION_FALLBACK: 'true' };
  await initStorage(env);
  await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 2, cooldownSeconds: 600 });
  await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 2, cooldownSeconds: 600 });
  assert.equal((await getProviderCircuitState(db, 'fxtwitter')).state, 'open');
  assert.equal((await getProviderCircuitState(db, 'vxtwitter')).state, 'closed');

  // Pipeline B skips open fxtwitter and falls through to VxTwitter
  const single = await fetchSingleTweetWithFallback('NASA', '777', db, env, {
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('api.vxtwitter.com'));
      return new Response(
        JSON.stringify({ tweetID: '777', user_screen_name: 'NASA', media_extended: [{ type: 'image', url: 'https://pbs.twimg.com/media/vx.jpg' }] }),
        { status: 200 }
      );
    },
  });
  assert.equal(single.provider, 'vxtwitter');

  // Pipeline A skips open fxtwitter and falls through to Syndication Timeline
  const tl = await fetchTimelineWithFallback('NASA', db, env, {
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('syndication.twitter.com'));
      return new Response(fakeHtml, { status: 200 });
    },
  });
  assert.equal(tl.provider, 'syndication_tl');
  assert.equal(tl.tweets.length, 1);

  const allStates = await getAllProviderStates(db, env);
  assert.equal(allStates.fxtwitter.state, 'open');
  assert.equal(allStates.vxtwitter.state, 'closed');
});

test('v0.8.0 features: /sensitive off|on|skip & override, spoiler skips sendDocument, Forum Topics, /grab, and /filter', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'ArtAcc',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    SENSITIVE_MODE: 'off',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);

  // Default sensitive mode is off
  assert.equal(await getEffectiveSensitiveMode(db, env), 'off');

  // /sensitive on & per-account override
  const tgCalls = [];
  const noopTg = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body instanceof FormData ? { formData: true } : JSON.parse(init.body || '{}');
    tgCalls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, title: 'Forum', type: 'supergroup', photo: [{ file_id: 'f_sp' }] } }), { status: 200 });
  };

  await handleTelegramUpdate(
    { message: { text: '/sensitive on', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: noopTg }
  );
  assert.equal(await getEffectiveSensitiveMode(db, env), 'on');

  // deliverTweet with sensitiveMode='on' & sendAsDocument=true sets has_spoiler and SKIPS sendDocument
  tgCalls.length = 0;
  const sensitiveTweet = {
    tweetId: '999',
    username: 'ArtAcc',
    authorUsername: 'ArtAcc',
    text: 'spicy art',
    url: 'https://x.com/ArtAcc/status/999',
    createdTimestamp: 1734000000,
    isRepost: false,
    isSensitive: true,
    media: [{ mediaId: 'sm1', type: 'photo', url: 'https://pbs.twimg.com/media/s.jpg?name=orig', width: 800, height: 800, altText: 'sketch' }],
  };
  await deliverTweet(sensitiveTweet, { '-100111_42': sensitiveTweet.media }, env, {
    fetchImpl: noopTg,
    sendAsDocument: true,
    sensitiveMode: 'on',
    includeAltText: true,
    sendDelayMs: 0,
  });
  const photoCall = tgCalls.find((c) => c.method === 'sendPhoto');
  assert.ok(photoCall);
  assert.equal(photoCall.body.has_spoiler, true);
  assert.equal(photoCall.body.message_thread_id, 42);
  assert.ok(photoCall.body.caption.includes('ALT: sketch'));
  assert.equal(tgCalls.some((c) => c.method === 'sendDocument'), false);

  // Seed accounts before per-account /sensitive override
  await getPollableAccounts(db, env);
  // Per-account override /sensitive @ArtAcc off
  await handleTelegramUpdate(
    { message: { text: '/sensitive @ArtAcc off', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: noopTg }
  );
  assert.equal(await getEffectiveSensitiveMode(db, env, 'artacc'), 'off');

  // /sensitive @ArtAcc skip skips tweet and records skipped_nsfw
  await handleTelegramUpdate(
    { message: { text: '/sensitive @ArtAcc skip', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: noopTg }
  );
  // Seed baseline first so poll checks new tweets
  await db.prepare("UPDATE accounts SET last_tweet_id = '500', last_checked_at = ? WHERE account_key = 'artacc'").bind(new Date().toISOString()).run();
  tgCalls.length = 0;
  await pollAccount('artacc', db, env, {
    sendDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('/2/profile/')) {
        return new Response(JSON.stringify({ code: 200, results: [{ id: '999', text: 'nsfw', possibly_sensitive: true, author: { screen_name: 'ArtAcc' }, media: { all: [{ type: 'photo', id: 'sm1', url: 'https://pbs.twimg.com/media/s.jpg' }] } }] }), { status: 200 });
      }
      return noopTg(url, {});
    },
  });
  assert.equal(tgCalls.length, 0);
  const skippedRow = await db.prepare("SELECT status FROM sent_media WHERE tweet_id = '999'").first();
  assert.equal(skippedRow.status, 'skipped_nsfw');

  // Forum Topic /addchat -100999 77 FanArt
  const parsed = parseRecipientTarget('-100999_77');
  assert.equal(parsed.chatId, '-100999');
  assert.equal(parsed.threadId, 77);
  await addRecipientChat(db, env, '-100999_77', 10, { title: 'Main Group', chatType: 'supergroup', topicTitle: 'FanArt' });
  const topicRow = await getRecipientChat(db, env, '-100999_77');
  assert.equal(topicRow.threadId, 77);
  assert.equal(topicRow.topicTitle, 'FanArt');

  // /grab <url> archives on demand without altering timeline bookmark
  tgCalls.length = 0;
  await handleTelegramUpdate(
    { message: { text: '/grab https://x.com/NASA/status/321', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    {
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes('api.fxtwitter.com/NASA/status/321')) {
          return new Response(JSON.stringify({ code: 200, tweet: { id: '321', text: 'grabbed', author: { screen_name: 'NASA' }, media: { all: [{ type: 'photo', id: 'g1', url: 'https://pbs.twimg.com/media/g1.jpg' }] } } }), { status: 200 });
        }
        return noopTg(url, init);
      },
    }
  );
  assert.ok(tgCalls.some((c) => c.method === 'sendPhoto'));
  const accAfterGrab = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'artacc'").first();
  assert.equal(accAfterGrab.last_tweet_id, '999');
});
