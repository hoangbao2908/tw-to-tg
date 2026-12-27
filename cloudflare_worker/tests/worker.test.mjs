import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(TEST_DIR, '..');

import {
  deriveWebhookSecret,
  handleTelegramUpdate,
  isAuthorizedCallback,
  isAuthorizedMessage,
  setupTelegramWebhook,
} from '../src/bot.js';
import {
  fetchProfile,
  fetchSingleStatusDetailed,
  fetchUserMedia,
  fetchUserMediaWithCursor,
  lookupProfileDetailed,
  normalizePhotoUrl,
  parseFxTwitterStatus,
} from '../src/fx.js';
import {
  fetchSingleTweetDetailed,
  fetchSingleTweetWithFallback,
  fetchTimelineWithFallback,
  formatCircuitWait,
  getAllProviderStates,
  resetProviderCircuits,
  runProviderShadowDiff,
} from '../src/providers/index.js';
import { parseRssTweetIds, fetchRssTimeline } from '../src/providers/rss.js';
import {
  computeSyndicationToken,
  extractSyndicationTimelineTweets,
  fetchSyndicationStatusDetailed,
  fetchSyndicationTimeline,
  parseSyndicationTweet,
} from '../src/providers/syndication.js';
import { fetchVxTwitterStatusDetailed, parseVxTwitterStatus } from '../src/providers/vxtwitter.js';
import worker, {
  computeDynamicBackfillBatch,
  handleDownloadRequest,
  pollAccount,
  processBackfillJob,
  processPendingHydrations,
  runPoll,
} from '../src/index.js';
import { sendAdminAlert } from '../src/logger.js';
import { ErrorCodes, SubrequestBudget, computeBackoffMs, parseRetryAfterSeconds } from '../src/retry.js';
import {
  calculateResourceBudget,
  computeNextAdaptiveState,
  computeStaggeredSchedule,
  formatInterval,
  getAdaptiveBounds,
  getAdaptiveTierInfo,
  parseIntervalSeconds,
} from '../src/scheduler.js';
import {
  redactSecrets,
  signDownloadUrl,
  validateAndBuildTwimgVideoUrl,
  verifyDownloadRequest,
} from '../src/security.js';
import {
  acquirePollLock,
  addRecipientChat,
  addTargetAccount,
  applyGlobalPollInterval,
  cancelActiveBackfillJobsForAccount,
  claimPendingTweet,
  createOrUpdateBackfillJob,
  enqueuePendingTweets,
  exportBackup,
  getAccountDailyStats,
  getAccountDailyStatsSummary,
  getAccountTweets7d,
  getAllProviderMetrics,
  getDuePendingTweets,
  getEffectiveAccounts,
  getEffectiveSensitiveMode,
  getEffectiveVideoConfig,
  getEffectiveWorkerPublicUrl,
  getGlobalPollIntervalSec,
  getPendingMediaByChat,
  getPendingTweetsCount,
  getPollableAccounts,
  getProviderCircuitState,
  getRecipientChat,
  hasPendingCronWork,
  initStorage,
  listDeadLetter,
  listRecipientChats,
  parseRecipientTarget,
  recordAccountDailyStat,
  recordAccountFailure,
  recordAccountSuccess,
  recordBackfillJobError,
  recordPendingTweetFailure,
  recordProviderCircuitFailure,
  releasePollLock,
  removeTargetAccount,
  requeueDeadLetter,
  restoreBackup,
  runPeriodicMaintenance,
  setAccountPollMode,
  setAccountStatus,
  setAllNonFixedPollMode,
  setChatAllowedAccounts,
  setVideoMaxUploadMb,
  setVideoUploadMode,
  setWorkerPublicUrl,
  toggleChatAllowedAccount,
  updateRecipientChatMeta,
  upsertRetryItem,
  utcDayCutoff,
  utcDayString,
} from '../src/storage.js';
import { describeError } from '../src/error_ux.js';
import {
  clearBackfillRetryMeta,
  getBackfillJobById,
  getBackfillRetryMeta,
  getEffectiveTimezone,
  getLatestResumableBackfillJob,
  listFailedMonitoredAccounts,
  recordBackfillRetryBackoff,
  setTimezone,
  updateBackfillJobStatus,
} from '../src/storage.js';
import {
  formatLocalTime,
  formatWaitAndLocalTime,
  parseTimezoneSpec,
  resolveEffectiveTimezoneSpec,
} from '../src/time.js';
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
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  // Phase 2: chat -100111 succeeds, 222222 fails -> queued in retry_queue
  phase = 2;
  const r2 = await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  assert.deepEqual(delivered, ['2:-100111']);
  assert.equal(r2.results[0].failedTweets, 1);

  // Force retry item due immediately
  await db.prepare("UPDATE retry_queue SET next_retry_at = '2020-01-01T00:00:00Z'").run();

  // Phase 3: retry succeeds -> ONLY 222222 receives tweet 101, NOT -100111!
  phase = 3;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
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

  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  phase = 2;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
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
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  handle = 'NewHandle';
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });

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

  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  phase = 2;
  const r2 = await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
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
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
  // Phase 2: new posts -> -100111 gets both, -100222 gets only NASA, -100333 gets none
  phase = 2;
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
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
  await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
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

test('v1.1.3 schema parity: consolidated schema.sql matches sequential migrations 0001 -> 0006', () => {
  const dbA = new DatabaseSync(':memory:');
  const dbB = new DatabaseSync(':memory:');

  const schemaSql = fs.readFileSync(path.join(WORKER_ROOT, 'schema.sql'), 'utf8');
  dbA.exec(schemaSql);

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

  const tablesA = dbA.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const tablesB = dbB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tablesA, tablesB);

  for (const t of tablesA) {
    const colsA = dbA.prepare(`PRAGMA table_info(${t})`).all().map((c) => ({
      name: c.name,
      type: c.type,
      notnull: c.notnull,
      dflt_value: c.dflt_value,
      pk: c.pk,
    })).sort((a, b) => a.name.localeCompare(b.name));
    const colsB = dbB.prepare(`PRAGMA table_info(${t})`).all().map((c) => ({
      name: c.name,
      type: c.type,
      notnull: c.notnull,
      dflt_value: c.dflt_value,
      pk: c.pk,
    })).sort((a, b) => a.name.localeCompare(b.name));
    assert.deepEqual(colsA, colsB, `Column mismatch on table ${t}`);
  }

  const idxA = dbA.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const idxB = dbB.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(idxA, idxB);
});

test('v0.9.0 hotfixes: recordAccountFailure works without ReferenceError and /filter command is no longer shadowed', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'Alpha',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    TRIGGER_KEY: 'secret-key',
  };
  await initStorage(env);

  // Hotfix #1.1: recordAccountFailure on brand-new and existing account
  const f1 = await recordAccountFailure(db, 'BrandNewUser', { errorCode: 'FX_5XX', errorMessage: 'boom' });
  assert.equal(f1.consecutiveErrors, 1);
  const accNew = await db.prepare("SELECT username, poll_mode FROM accounts WHERE account_key = 'brandnewuser'").first();
  assert.equal(accNew.username, 'BrandNewUser');
  assert.equal(accNew.poll_mode, 'global');

  await getPollableAccounts(db, env);
  await setAccountPollMode(db, 'Alpha', { mode: 'fixed', intervalSec: 600 });
  const f2 = await recordAccountFailure(db, 'alpha', { errorCode: 'FX_5XX', errorMessage: 'fail' });
  assert.equal(f2.consecutiveErrors, 1);
  const accAlpha = await db.prepare("SELECT poll_mode, poll_interval_sec FROM accounts WHERE account_key = 'alpha'").first();
  assert.equal(accAlpha.poll_mode, 'fixed');
  assert.equal(accAlpha.poll_interval_sec, 600);

  // Hotfix #1.2: /filter @Alpha media photo runs filter handler instead of /route menu
  const replies = [];
  await handleTelegramUpdate(
    { message: { text: '/filter @Alpha media photo', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    {
      fetchImpl: async (_url, init) => {
        replies.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      },
    }
  );
  assert.ok(replies[0].includes('Updated filters'));
  const filteredRow = await db.prepare("SELECT media_types_override FROM accounts WHERE account_key = 'alpha'").first();
  assert.equal(filteredRow.media_types_override, 'photo');
});

test('v0.9.0 polling scheduler: Global isolation, auto-stagger, Idle Fast Path, no_recipients schedule, /check bypass, /resume reset, and resource calculator', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'Acc1,Acc2,Acc3,FixedAcc',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    TRIGGER_KEY: 'secret-key',
    CRON_TICK_MINUTES: '5',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);
  await getPollableAccounts(db, env);

  // Interval parsing & validation
  assert.deepEqual(parseIntervalSeconds('5m'), { valid: true, seconds: 300 });
  assert.deepEqual(parseIntervalSeconds('1h'), { valid: true, seconds: 3600 });
  assert.equal(parseIntervalSeconds('10s').valid, false);
  assert.equal(parseIntervalSeconds('-5m'), null);
  assert.equal(parseIntervalSeconds('abc'), null);
  assert.equal(formatInterval(900), '15m');

  // Set FixedAcc to fixed 5m with explicit next_scheduled_poll_at sentinel
  const fixedSentinel = '2099-01-01T00:00:00.000Z';
  await setAccountPollMode(db, 'FixedAcc', { mode: 'fixed', intervalSec: 300 });
  await db.prepare("UPDATE accounts SET next_scheduled_poll_at = ? WHERE account_key = 'fixedacc'").bind(fixedSentinel).run();

  // /poll set 15m via Telegram updates ONLY global accounts & staggers them
  const tgMsgs = [];
  await handleTelegramUpdate(
    { message: { text: '/poll set 15m', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    {
      fetchImpl: async (_url, init) => {
        tgMsgs.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      },
    }
  );
  assert.equal(await getGlobalPollIntervalSec(db, env), 900);
  const fixedAfter = await db.prepare("SELECT poll_mode, poll_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'fixedacc'").first();
  assert.equal(fixedAfter.poll_mode, 'fixed');
  assert.equal(fixedAfter.poll_interval_sec, 300);
  assert.equal(fixedAfter.next_scheduled_poll_at, fixedSentinel);

  const globalsAfter = await db.prepare("SELECT account_key, next_scheduled_poll_at FROM accounts WHERE poll_mode = 'global' ORDER BY added_at ASC, account_key ASC").all();
  assert.equal(globalsAfter.results.length, 3);
  const uniqueTimes = new Set(globalsAfter.results.map((r) => r.next_scheduled_poll_at));
  assert.equal(uniqueTimes.size, 3);

  // Callback pl:g:1800 also preserves FixedAcc
  await handleTelegramUpdate(
    { callback_query: { id: 'cb1', data: 'pl:g:1800', from: { id: 42 }, message: { message_id: 9, chat: { id: 42 } } } },
    env,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }) }
  );
  assert.equal(await getGlobalPollIntervalSec(db, env), 1800);
  assert.equal(
    (await db.prepare("SELECT next_scheduled_poll_at FROM accounts WHERE account_key = 'fixedacc'").first()).next_scheduled_poll_at,
    fixedSentinel
  );

  // Zero-Write Idle Tick Fast Path: push all schedules into future -> 0 fetch, 0 lock, 0 poll_run
  await db.prepare("UPDATE accounts SET next_scheduled_poll_at = '2099-01-01T00:00:00.000Z'").run();
  let fetchCalled = false;
  const idleRes = await runPoll(env, {
    source: 'cron',
    fetchImpl: async () => { fetchCalled = true; throw new Error('Should not fetch when idle'); },
  });
  assert.equal(idleRes.skipped, 'idle');
  assert.equal(fetchCalled, false);
  const runsCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM poll_runs').first()).cnt;
  assert.equal(Number(runsCount), 0);
  assert.equal((await hasPendingCronWork(db)).idle, true);

  // source: 'http' (POST /run) bypasses schedule
  const forcedRun = await runPoll(env, {
    source: 'http',
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 }),
  });
  assert.equal(forcedRun.skipped, null);
  assert.equal(forcedRun.results.length, 4);

  // no_recipients advances next_scheduled_poll_at so Idle Fast Path stays intact
  await setChatAllowedAccounts(db, env, '-100111', []);
  await db.prepare("UPDATE accounts SET last_checked_at = '2025-01-01T00:00:00.000Z', next_scheduled_poll_at = NULL WHERE account_key = 'acc1'").run();
  const skipRes = await pollAccount('acc1', db, env, {
    fetchImpl: async () => { throw new Error('Should not fetch no_recipients'); },
  });
  assert.equal(skipRes.skipped, 'no_recipients');
  const acc1Sched = (await db.prepare("SELECT next_scheduled_poll_at FROM accounts WHERE account_key = 'acc1'").first()).next_scheduled_poll_at;
  assert.ok(acc1Sched && Date.parse(acc1Sched) > Date.now());

  // /resume resets both next_poll_at and next_scheduled_poll_at
  await db.prepare("UPDATE accounts SET status = 'paused', next_poll_at = '2099-01-01T00:00:00.000Z', next_scheduled_poll_at = '2099-01-01T00:00:00.000Z' WHERE account_key = 'acc1'").run();
  await handleTelegramUpdate(
    { message: { text: '/resume @Acc1', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }) }
  );
  const acc1Resumed = await db.prepare("SELECT status, next_poll_at, next_scheduled_poll_at FROM accounts WHERE account_key = 'acc1'").first();
  assert.equal(acc1Resumed.status, 'active');
  assert.equal(acc1Resumed.next_poll_at, null);
  assert.equal(acc1Resumed.next_scheduled_poll_at, null);

  // Resource Budget Calculator scenarios (0, 5@5m, 10@5m, 25@2m)
  assert.equal(calculateResourceBudget({ accounts: [], globalIntervalSec: 300, cronTickMinutes: 5 }).risk, 'SAFE');
  assert.equal(
    calculateResourceBudget({ accounts: Array(5).fill({ pollMode: 'global' }), globalIntervalSec: 300, cronTickMinutes: 5 }).risk,
    'SAFE'
  );
  assert.equal(
    calculateResourceBudget({ accounts: Array(10).fill({ pollMode: 'global' }), globalIntervalSec: 300, cronTickMinutes: 5 }).risk,
    'MODERATE'
  );
  const highBudget = calculateResourceBudget({
    accounts: Array(25).fill({ pollMode: 'global' }),
    globalIntervalSec: 120,
    cronTickMinutes: 1,
  });
  assert.equal(highBudget.risk, 'HIGH');
  const warnBudget = calculateResourceBudget({
    accounts: Array(2).fill({ pollMode: 'global' }),
    globalIntervalSec: 60,
    cronTickMinutes: 5,
  });
  assert.equal(warnBudget.belowCronTickWarning, true);
  assert.deepEqual(computeStaggeredSchedule([], 300), []);
});

test('v0.9.0 video streaming multipart (19-40 MB), lazy probe, /dl download buttons, deferral & mixed album safety', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'VidAcc',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    TRIGGER_KEY: 'dl-secret-key',
    ADMIN_USER_ID: '42',
    WORKER_PUBLIC_URL: 'https://worker.example.com',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);

  // /video CLI controls
  await handleTelegramUpdate(
    { message: { text: '/video mode best', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }) }
  );
  await handleTelegramUpdate(
    { message: { text: '/video max 42', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 }) }
  );
  const vcfg = await getEffectiveVideoConfig(db, env);
  assert.equal(vcfg.mode, 'best');
  assert.equal(vcfg.maxUploadMb, 42);

  // 1) Video 1080p = 120 MB + 720p = 32 MB (lazy probe picks 720p, skips 120 MB, streams multipart, attaches Download HD button)
  const MB = 1024 * 1024;
  const fakeStreamBytes = new Uint8Array(64);
  fakeStreamBytes.set(FAKE_MP4, 0);
  const observed = { tgStreamPosts: 0, tgFileIdReuses: 0, hdButtonUrl: null, probed: [], contentLengthHeader: null, getCount: 0 };

  const videoTweet = {
    tweetId: '7001',
    username: 'VidAcc',
    authorUsername: 'VidAcc',
    text: 'Big launch video',
    url: 'https://x.com/VidAcc/status/7001',
    createdTimestamp: 1734000000,
    isRepost: false,
    isSensitive: false,
    media: [
      {
        mediaId: 'v7001',
        type: 'video',
        url: 'https://video.twimg.com/ext_tw_video/7001/pu/vid/1080.mp4',
        thumbnailUrl: 'https://pbs.twimg.com/media/thumb.jpg',
        width: 1280,
        height: 720,
        duration: 45,
        formats: [
          { container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7001/pu/vid/1080.mp4', bitrate: 5000000 },
          { container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7001/pu/vid/720.mp4', bitrate: 2000000 },
          { container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7001/pu/vid/360.mp4', bitrate: 500000 },
        ],
      },
    ],
  };

  const mockVideoFetch = async (url, init = {}) => {
    const s = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (s.includes('video.twimg.com') && method === 'HEAD') {
      observed.probed.push(s);
      if (s.includes('1080.mp4')) return new Response(null, { status: 200, headers: { 'Content-Length': String(120 * MB) } });
      if (s.includes('720.mp4')) return new Response(null, { status: 200, headers: { 'Content-Length': String(32 * MB) } });
      return new Response(null, { status: 200, headers: { 'Content-Length': String(12 * MB) } });
    }
    if (s.includes('video.twimg.com/ext_tw_video/7001/pu/vid/720.mp4') && method === 'GET') {
      observed.getCount++;
      return new Response(fakeStreamBytes, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(fakeStreamBytes.byteLength) },
      });
    }
    if (s.includes('pbs.twimg.com/media/thumb.jpg')) {
      return new Response(FAKE_JPEG, { status: 200, headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(FAKE_JPEG.byteLength) } });
    }
    if (s.includes('api.telegram.org/bot') && s.endsWith('/sendVideo')) {
      if (init.body instanceof ReadableStream) {
        observed.tgStreamPosts++;
        observed.contentLengthHeader = init.headers['Content-Length'];
        const reader = init.body.getReader();
        const chunks = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
        }
        const total = chunks.reduce((a, c) => a + c.byteLength, 0);
        assert.equal(String(total), init.headers['Content-Length']);
        const text = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
        assert.ok(text.includes('name="video"'));
        assert.ok(text.includes('name="thumbnail"'));
        assert.ok(text.includes('Download HD'));
        const m = /https:\/\/worker\.example\.com\/dl\?[^"\\]+/.exec(text);
        if (m) observed.hdButtonUrl = m[0];
        return new Response(JSON.stringify({ ok: true, result: { video: { file_id: 'STREAMED_VID_ID' } } }), { status: 200 });
      }
      const body = JSON.parse(init.body);
      if (body.video === 'STREAMED_VID_ID') observed.tgFileIdReuses++;
      return new Response(JSON.stringify({ ok: true, result: { video: { file_id: 'STREAMED_VID_ID' } } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const rStream = await deliverTweet(
    videoTweet,
    { '-100111': videoTweet.media, '-100222': videoTweet.media },
    env,
    {
      fetchImpl: mockVideoFetch,
      sendDelayMs: 0,
      videoConfig: { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
      runContext: { largeVideoUploads: 0, maxLargeVideoUploads: 1 },
      workerPublicUrl: 'https://worker.example.com',
    }
  );
  assert.equal(rStream.deferred, false);
  assert.equal(observed.probed.length, 2);
  assert.equal(observed.tgStreamPosts, 1);
  assert.equal(observed.tgFileIdReuses, 1);
  assert.ok(observed.hdButtonUrl && observed.hdButtonUrl.includes('/dl?'));

  // 2) Deferral when MAX_LARGE_VIDEO_UPLOADS_PER_RUN reached (Mixed Album: 2 photos + 1 large video 30 MB)
  const mixedTweet = {
    tweetId: '7002',
    username: 'VidAcc',
    authorUsername: 'VidAcc',
    text: 'Mixed album',
    url: 'https://x.com/VidAcc/status/7002',
    createdTimestamp: 1734000001,
    isRepost: false,
    isSensitive: false,
    media: [
      { mediaId: 'p1', type: 'photo', url: 'https://pbs.twimg.com/media/p1.jpg', width: 800, height: 600 },
      { mediaId: 'p2', type: 'photo', url: 'https://pbs.twimg.com/media/p2.jpg', width: 800, height: 600 },
      { mediaId: 'v30', type: 'video', url: 'https://video.twimg.com/ext_tw_video/7002/30.mp4', formats: [{ container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7002/30.mp4', bitrate: 3000000 }] },
    ],
  };
  const rDefer = await deliverTweet(mixedTweet, { '-100111': mixedTweet.media }, env, {
    sendDelayMs: 0,
    videoConfig: { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
    runContext: { largeVideoUploads: 1, maxLargeVideoUploads: 1 },
    fetchImpl: async (url) => {
      if (String(url).includes('30.mp4')) return new Response(null, { status: 200, headers: { 'Content-Length': String(30 * MB) } });
      if (String(url).includes('sendMediaGroup')) {
        return new Response(JSON.stringify({ ok: true, result: [{ photo: [{ file_id: 'fp1' }] }, { photo: [{ file_id: 'fp2' }] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    },
  });
  assert.equal(rDefer.deferred, true);
  assert.deepEqual(rDefer.deferredMediaIds, ['v30']);
  assert.equal(rDefer.failed.length, 0);
  assert.equal(rDefer.delivered.p1, 'sent');
  assert.equal(rDefer.delivered.p2, 'sent');
  assert.equal(rDefer.delivered.v30, undefined);

  // 3) All variants > 100 MB -> 0 byte GET, Link Card has BOTH Play full video AND Download MP4 buttons
  let bigGetCount = 0;
  let linkKeyboard = null;
  const hugeTweet = {
    tweetId: '7003',
    username: 'VidAcc',
    authorUsername: 'VidAcc',
    text: 'Huge 120MB video',
    url: 'https://x.com/VidAcc/status/7003',
    createdTimestamp: 1734000002,
    isRepost: false,
    isSensitive: false,
    media: [
      {
        mediaId: 'vHuge',
        type: 'video',
        url: 'https://video.twimg.com/ext_tw_video/7003/120.mp4',
        thumbnailUrl: 'https://pbs.twimg.com/media/h.jpg',
        duration: 300,
        formats: [{ container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7003/120.mp4', bitrate: 8000000 }],
      },
    ],
  };
  await deliverTweet(hugeTweet, { '-100111': hugeTweet.media }, env, {
    sendDelayMs: 0,
    videoConfig: { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
    workerPublicUrl: 'https://worker.example.com',
    fetchImpl: async (url, init = {}) => {
      const m = (init.method || 'GET').toUpperCase();
      if (String(url).includes('120.mp4')) {
        if (m === 'HEAD') return new Response(null, { status: 200, headers: { 'Content-Length': String(120 * MB) } });
        bigGetCount++;
        throw new Error('Should NEVER GET a 120MB video');
      }
      if (String(url).includes('sendPhoto')) {
        linkKeyboard = JSON.parse(init.body).reply_markup.inline_keyboard;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    },
  });
  assert.equal(bigGetCount, 0);
  assert.equal(linkKeyboard[0].length, 2);
  assert.ok(linkKeyboard[0][0].text.includes('Play full video'));
  assert.ok(linkKeyboard[0][1].text.includes('Download MP4'));
  assert.ok(linkKeyboard[0][1].url.startsWith('https://worker.example.com/dl?'));

  // 4) Bad magic bytes (HTML disguised as MP4) cancels stream BEFORE POSTing to Telegram
  let tgPostOnHtml = false;
  const badStreamRes = await deliverTweet(
    {
      ...hugeTweet,
      tweetId: '7004',
      media: [{ mediaId: 'vBad', type: 'video', url: 'https://video.twimg.com/ext_tw_video/7004/25.mp4', formats: [{ container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7004/25.mp4', bitrate: 1000 }] }],
    },
    { '-100111': [{ mediaId: 'vBad', type: 'video', url: 'https://video.twimg.com/ext_tw_video/7004/25.mp4', formats: [{ container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/7004/25.mp4', bitrate: 1000 }] }] },
    env,
    {
      sendDelayMs: 0,
      videoConfig: { mode: 'best', maxUploadMb: 40, maxLargeUploadsPerRun: 1 },
      runContext: { largeVideoUploads: 0, maxLargeVideoUploads: 1 },
      workerPublicUrl: 'https://worker.example.com',
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        const m = (init.method || 'GET').toUpperCase();
        if (s.includes('25.mp4') && m === 'HEAD') return new Response(null, { status: 200, headers: { 'Content-Length': String(25 * MB) } });
        if (s.includes('25.mp4') && m === 'GET') {
          return new Response(new TextEncoder().encode('<html>blocked</html>'), {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': '20' },
          });
        }
        if (s.includes('sendVideo') && init.body instanceof ReadableStream) tgPostOnHtml = true;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      },
    }
  );
  assert.equal(tgPostOnHtml, false);
  assert.equal(badStreamRes.delivered.vBad, 'link');
});

test('v0.9.0 signed GET /dl proxy: valid Range stream, 403 invalid/expired, 503 missing key, 400 SSRF, auto-refresh & backup roundtrip', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    TRIGGER_KEY: 'my-super-secret',
    ADMIN_USER_ID: '42',
  };
  await initStorage(env);

  const signedUrl = await signDownloadUrl({
    workerPublicUrl: 'https://worker.example.com',
    videoUrl: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/1080.mp4?tag=12',
    tweetId: '12345',
    username: 'NASA',
    mediaId: 'm1',
    ttlDays: 7,
    env,
    nowSec: 1700000000,
  });
  assert.ok(signedUrl && signedUrl.length < 260);

  // Missing TRIGGER_KEY -> 503 fail-closed
  const v503 = await verifyDownloadRequest(new Request(signedUrl), { ...env, TRIGGER_KEY: '' }, { nowSec: 1700000100 });
  assert.equal(v503.status, 503);

  // Expired -> 403
  const vExp = await verifyDownloadRequest(new Request(signedUrl), env, { nowSec: 1700000000 + 8 * 86400 });
  assert.equal(vExp.status, 403);

  // Tampered sig -> 403
  const vBadSig = await verifyDownloadRequest(new Request(signedUrl.replace(/sig=[^&]+/, 'sig=0000')), env, { nowSec: 1700000100 });
  assert.equal(vBadSig.status, 403);

  // SSRF / path traversal -> null / 400
  assert.equal(validateAndBuildTwimgVideoUrl(btoa('..//evil.com/x.mp4')), null);
  assert.equal(validateAndBuildTwimgVideoUrl(btoa('https://evil.com/x.mp4')), null);

  // Valid Range request via handleDownloadRequest
  const freshSigned = await signDownloadUrl({
    workerPublicUrl: 'https://worker.example.com',
    videoUrl: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/1080.mp4',
    tweetId: '12345',
    username: 'NASA',
    mediaId: 'm1',
    ttlDays: 7,
    env,
  });
  let receivedRange = null;
  const dlRes = await handleDownloadRequest(
    new Request(freshSigned, { headers: { Range: 'bytes=0-11' } }),
    env,
    {
      fetchImpl: async (_url, init) => {
        receivedRange = init.headers.Range;
        return new Response(FAKE_MP4, {
          status: 206,
          headers: { 'Content-Length': '12', 'Content-Range': 'bytes 0-11/100' },
        });
      },
    }
  );
  assert.equal(dlRes.status, 206);
  assert.equal(receivedRange, 'bytes=0-11');
  assert.ok(dlRes.headers.get('Content-Disposition').startsWith('attachment; filename="NASA_12345.mp4"'));
  assert.equal(dlRes.headers.get('Accept-Ranges'), 'bytes');

  // Auto-refresh on upstream 404 via Pipeline B
  const refreshedRes = await handleDownloadRequest(new Request(freshSigned), env, {
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('1080.mp4')) return new Response('gone', { status: 404 });
      if (s.includes('api.fxtwitter.com/NASA/status/12345')) {
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: '12345',
              author: { screen_name: 'NASA' },
              media: {
                all: [
                  {
                    id: 'm1',
                    type: 'video',
                    url: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/refreshed.mp4',
                    formats: [{ container: 'mp4', url: 'https://video.twimg.com/ext_tw_video/12345/pu/vid/refreshed.mp4', bitrate: 2000 }],
                  },
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (s.includes('refreshed.mp4')) {
        return new Response(FAKE_MP4, { status: 200, headers: { 'Content-Length': '12' } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(refreshedRes.status, 200);

  // Backup/Restore preserves v0.9.0 polling & video settings
  await getPollableAccounts(db, env);
  await setAccountPollMode(db, 'NASA', { mode: 'fixed', intervalSec: 1200 });
  await applyGlobalPollInterval(db, 600);
  await setVideoUploadMode(db, 'eco');
  await setVideoMaxUploadMb(db, 38);
  await setWorkerPublicUrl(db, 'https://saved.workers.dev');

  const backup = await exportBackup(db, env);
  const db2 = createMemoryD1();
  await initStorage({ STATE_DB: db2 });
  await restoreBackup(db2, backup);

  const nasaRestored = await db2.prepare("SELECT poll_mode, poll_interval_sec FROM accounts WHERE account_key = 'nasa'").first();
  assert.equal(nasaRestored.poll_mode, 'fixed');
  assert.equal(nasaRestored.poll_interval_sec, 1200);
  assert.equal(await getGlobalPollIntervalSec(db2, env), 600);
  assert.deepEqual(await getEffectiveVideoConfig(db2, env), { mode: 'eco', maxUploadMb: 38, maxLargeUploadsPerRun: 1 });
  assert.equal(await getEffectiveWorkerPublicUrl(db2, {}), 'https://saved.workers.dev');
});

test('protected vs suspended vs transient 403 classification and profile cross-verification', async () => {
  // 1) Protected account returning empty HTTP 403 on /media + protected: true on /2/profile/<user>
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'xcxazzz',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    const tgMessages = [];
    let syndicationCalled = false;
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('syndication.twitter.com')) {
        syndicationCalled = true;
        return new Response('<html></html>', { status: 200 });
      }
      if (s.includes('/2/profile/xcxazzz/media')) {
        return new Response('', { status: 403 });
      }
      if (s.endsWith('/2/profile/xcxazzz')) {
        return new Response(
          JSON.stringify({ code: 200, user: { id: '1870887578221867009', screen_name: 'xcxazzz', protected: true } }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org/bot')) {
        tgMessages.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const r1 = await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    assert.equal(r1.results[0].errorCode, 'FX_403_PROTECTED');
    assert.equal(syndicationCalled, false, 'Confirmed protected account must not fall through to syndication_tl');

    const row1 = await db.prepare("SELECT * FROM accounts WHERE account_key = 'xcxazzz'").first();
    assert.equal(row1.status, 'protected');
    assert.equal(row1.last_error_code, 'FX_403_PROTECTED');
    assert.equal(row1.consecutive_errors, 1);
    const delay1Min = (Date.parse(row1.next_poll_at) - Date.now()) / 60000;
    assert.ok(delay1Min > 10 && delay1Min <= 16, `Expected ~15m backoff, got ${delay1Min.toFixed(1)}m`);

    assert.equal(tgMessages.length, 1);
    assert.ok(tgMessages[0].includes('(protected)'));
    assert.ok(tgMessages[0].includes('FX_403_PROTECTED'));
    assert.ok(!tgMessages[0].includes('(suspended)'));

    // Repeat failure while already protected: no duplicate alert, backoff escalates to ~60m
    await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    // Clear next_poll_at so second poll actually hits the account
    await db.prepare("UPDATE accounts SET next_poll_at = NULL WHERE account_key = 'xcxazzz'").run();
    await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });

    const row2 = await db.prepare("SELECT * FROM accounts WHERE account_key = 'xcxazzz'").first();
    assert.equal(row2.status, 'protected');
    assert.equal(row2.consecutive_errors, 2);
    const delay2Min = (Date.parse(row2.next_poll_at) - Date.now()) / 60000;
    assert.ok(delay2Min > 50 && delay2Min <= 61, `Expected ~60m backoff, got ${delay2Min.toFixed(1)}m`);
    assert.equal(tgMessages.length, 1, 'Repeat protected failure must not re-send alert');
  }

  // 2) Protected account returning HTTP 500 on /media + protected: true on /2/profile/<user>
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'xcxazzz',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    const tgMessages = [];
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/xcxazzz/media')) {
        return new Response('', { status: 500 });
      }
      if (s.endsWith('/2/profile/xcxazzz')) {
        return new Response(
          JSON.stringify({ code: 200, user: { id: '1870887578221867009', screen_name: 'xcxazzz', protected: true } }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org/bot')) {
        tgMessages.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    assert.equal(res.results[0].errorCode, 'FX_403_PROTECTED');
    const row = await db.prepare("SELECT * FROM accounts WHERE account_key = 'xcxazzz'").first();
    assert.equal(row.status, 'protected');
    assert.equal(row.last_error_code, 'FX_403_PROTECTED');
    assert.equal((await getProviderCircuitState(db, 'fxtwitter')).failures, 0);

    // /list displays 🔒 protected icon and status
    await handleTelegramUpdate(
      { message: { text: '/list', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      { fetchImpl: mockFetch }
    );
    const listText = tgMessages.at(-1);
    assert.ok(listText.includes('🔒'));
    assert.ok(listText.includes('protected'));
  }

  // 3) Public account returning transient empty HTTP 403 on /media + protected: false on /2/profile/<user>
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'sanjiaoyuan',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    const tgMessages = [];
    let recover = false;
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/sanjiaoyuan/media')) {
        if (!recover) return new Response('', { status: 403 });
        return new Response(
          JSON.stringify({
            code: 200,
            results: [
              {
                id: '2133797410954690621',
                text: 'ok',
                author: { id: '1497164297474293760', screen_name: 'sanjiaoyuan' },
                media: { all: [{ type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/p1.jpg' }] },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (s.endsWith('/2/profile/sanjiaoyuan')) {
        return new Response(
          JSON.stringify({ code: 200, user: { id: '1497164297474293760', screen_name: 'sanjiaoyuan', protected: false } }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org/bot')) {
        tgMessages.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const r1 = await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    assert.equal(r1.results[0].errorCode, 'FX_403_TRANSIENT');
    const row1 = await db.prepare("SELECT * FROM accounts WHERE account_key = 'sanjiaoyuan'").first();
    assert.equal(row1.status, 'active');
    assert.equal(row1.consecutive_errors, 1);
    assert.equal(row1.last_error_code, 'FX_403_TRANSIENT');
    assert.equal(tgMessages.length, 0, 'Transient 403 on public account must not trigger admin alert on first error');

    recover = true;
    await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    const row2 = await db.prepare("SELECT * FROM accounts WHERE account_key = 'sanjiaoyuan'").first();
    assert.equal(row2.status, 'active');
    assert.equal(row2.consecutive_errors, 0);
    assert.equal(row2.last_error_code, null);
  }

  // 4) Confirmed suspended account (403 with "suspended" message)
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'BannedUser',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    const tgMessages = [];
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/BannedUser/media')) {
        return new Response(JSON.stringify({ code: 403, message: 'User has been suspended' }), { status: 403 });
      }
      if (s.includes('api.telegram.org/bot')) {
        tgMessages.push(JSON.parse(init.body).text);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const r = await runPoll(env, { fetchImpl: mockFetch, ignoreSchedule: true, sendDelayMs: 0 });
    assert.equal(r.results[0].errorCode, 'FX_403_SUSPENDED');
    const row = await db.prepare("SELECT * FROM accounts WHERE account_key = 'banneduser'").first();
    assert.equal(row.status, 'suspended');
    assert.equal(tgMessages.length, 1);
    assert.ok(tgMessages[0].includes('(suspended)'));
    assert.ok(tgMessages[0].includes('FX_403_SUSPENDED'));
  }

  // 5) /add on a protected account whose /media returns HTTP 500 falls back to v1 profile
  {
    const { lookupProfileDetailed } = await import('../src/fx.js');
    const res = await lookupProfileDetailed('xcxazzz', {
      maxAttempts: 1,
      baseDelayMs: 0,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/2/profile/xcxazzz/media')) {
          return new Response('', { status: 500 });
        }
        if (s.endsWith('/xcxazzz')) {
          return new Response(
            JSON.stringify({ code: 200, user: { id: '1870887578221867009', screen_name: 'xcxazzz', protected: true } }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(res.status, 'protected');
    assert.equal(res.errorCode, 'FX_403_PROTECTED');
    assert.equal(res.user.id, '1870887578221867009');
  }
});

test('syndication empty timeline guard, early protected fast-fail, and interactive /check UX + time guard', async () => {
  // 1) Empty Syndication timeline (entries: []) must NOT reset a protected account to active
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'xcxazzz',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await db
      .prepare(
        `INSERT INTO accounts (account_key, username, status, is_monitored, consecutive_errors, last_error_code, added_at)
         VALUES ('xcxazzz', 'xcxazzz', 'protected', 1, 1, 'FX_403_PROTECTED', ?)`
      )
      .bind(new Date().toISOString())
      .run();

    const emptySyndHtml = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { timeline: { entries: [] } } },
    })}</script></html>`;

    const res = await runPoll(env, {
      ignoreSchedule: true,
      sendDelayMs: 0,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/2/profile/xcxazzz/media')) return new Response('', { status: 500 });
        if (s.endsWith('/2/profile/xcxazzz')) return new Response('', { status: 500 });
        if (s.includes('syndication.twitter.com')) return new Response(emptySyndHtml, { status: 200 });
        if (s.includes('api.telegram.org/bot')) return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(res.results[0].errorCode, 'FX_5XX');
    const row = await db.prepare("SELECT status, consecutive_errors FROM accounts WHERE account_key = 'xcxazzz'").first();
    assert.equal(row.consecutive_errors, 2);
    assert.notEqual(row.status, 'active');
    assert.equal((await getProviderCircuitState(db, 'syndication_tl')).failures, 0);
  }

  // 2) Early fast-fail on protected account returning 500 or 404 (even with maxAttempts=2 and xUserId set)
  for (const mediaStatus of [500, 404]) {
    const calls = [];
    await assert.rejects(
      () =>
        fetchUserMediaWithCursor('xcxazzz', {
          xUserId: '1870887578221867009',
          maxAttempts: 2,
          baseDelayMs: 0,
          fetchImpl: async (url) => {
            const s = String(url);
            calls.push(s);
            if (s.includes('/2/profile/xcxazzz/media')) return new Response('', { status: mediaStatus });
            if (s.endsWith('/2/profile/xcxazzz')) {
              return new Response(
                JSON.stringify({ code: 200, user: { id: '1870887578221867009', screen_name: 'xcxazzz', protected: true } }),
                { status: 200 }
              );
            }
            return new Response('unexpected', { status: 500 });
          },
        }),
      (err) => err.errorCode === 'FX_403_PROTECTED' && err.confirmedAccountBlock === true
    );
    assert.equal(calls.length, 2, `Expected exactly 2 calls (id media + profile) on HTTP ${mediaStatus}, got: ${calls.join(', ')}`);
    assert.ok(calls[0].includes('id%3A1870887578221867009'), `Expected id-first fetch, got: ${calls[0]}`);
  }

  // 3) Interactive /check @xcxazzz edits status message in place with elapsed time & shows 🔒 protected
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'xcxazzz',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await getPollableAccounts(db, env);

    const tgCalls = [];
    await handleTelegramUpdate(
      { message: { text: '/check @xcxazzz', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      {
        pollAccountFn: pollAccount,
        runPollFn: runPoll,
        fetchImpl: async (url, init = {}) => {
          const s = String(url);
          if (s.includes('/2/profile/xcxazzz/media')) return new Response('', { status: 500 });
          if (s.endsWith('/2/profile/xcxazzz')) {
            return new Response(
              JSON.stringify({ code: 200, user: { id: '1870887578221867009', screen_name: 'xcxazzz', protected: true } }),
              { status: 200 }
            );
          }
          if (s.includes('api.telegram.org/bot')) {
            const method = s.split('/').pop();
            const body = JSON.parse(init.body);
            tgCalls.push({ method, body });
            return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      }
    );
    const editCall = tgCalls.find((c) => c.method === 'editMessageText');
    assert.ok(editCall, 'Expected /check to edit the Checking... message in place');
    assert.equal(editCall.body.message_id, 501);
    assert.ok(editCall.body.text.includes('🔒 protected'));
    assert.ok(/\(\d+\.\ds\)/.test(editCall.body.text));
    const row = await db.prepare("SELECT status, last_error_code FROM accounts WHERE account_key = 'xcxazzz'").first();
    assert.equal(row.status, 'protected');
    assert.equal(row.last_error_code, 'FX_403_PROTECTED');
  }

  // 4) runPoll respects maxDurationMs soft time guard and defers remaining accounts
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'AccOne,AccTwo,AccThree',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    const out = await runPoll(env, {
      source: 'bot',
      ignoreSchedule: true,
      maxDurationMs: 1,
      sendDelayMs: 0,
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 });
      },
    });
    assert.equal(out.results.length, 2);
    assert.equal(out.results[1].deferred, true);
    assert.equal(out.results[1].reason, 'TIME_BUDGET_EXCEEDED');
  }
});

test('v1.0.0 adaptive polling bounds, step-ladder, hysteresis, 7d activity cap, and instant snap-back', () => {
  // Bounds validation: empty, NaN, negative, >86400, <cronTick, min>max
  assert.deepEqual(getAdaptiveBounds({ CRON_TICK_MINUTES: '5' }), { minSec: 300, maxSec: 5400, tickSec: 300 });
  assert.deepEqual(
    getAdaptiveBounds({ CRON_TICK_MINUTES: '5', ADAPTIVE_MIN_INTERVAL_SEC: 'abc', ADAPTIVE_MAX_INTERVAL_SEC: '-10' }),
    { minSec: 300, maxSec: 5400, tickSec: 300 }
  );
  assert.deepEqual(
    getAdaptiveBounds({ CRON_TICK_MINUTES: '5', ADAPTIVE_MIN_INTERVAL_SEC: '60', ADAPTIVE_MAX_INTERVAL_SEC: '999999' }),
    { minSec: 300, maxSec: 86400, tickSec: 300 }
  );
  assert.deepEqual(
    getAdaptiveBounds({ CRON_TICK_MINUTES: '5', ADAPTIVE_MIN_INTERVAL_SEC: '3600', ADAPTIVE_MAX_INTERVAL_SEC: '600' }),
    { minSec: 3600, maxSec: 3600, tickSec: 300 }
  );

  // Step-ladder progression for dormant account (tweets_7d < 4): 3 empty polls per step
  const steps = [];
  let streak = 0;
  let iv = 300;
  for (let i = 1; i <= 13; i++) {
    const next = computeNextAdaptiveState({
      currentStreak: streak,
      currentIntervalSec: iv,
      hadNewTweets: false,
      tweets7d: 0,
      minSec: 300,
      maxSec: 5400,
    });
    streak = next.nextStreak;
    iv = next.nextIntervalSec;
    steps.push(iv);
  }
  assert.deepEqual(steps, [300, 300, 600, 600, 600, 1200, 1200, 1200, 2700, 2700, 2700, 5400, 5400]);

  // 7-day activity cap
  const activeCap = computeNextAdaptiveState({ currentStreak: 20, hadNewTweets: false, tweets7d: 14, minSec: 300, maxSec: 5400 });
  assert.equal(activeCap.tierKey, 'moderate');
  assert.equal(activeCap.nextIntervalSec, 1200);

  const midCap = computeNextAdaptiveState({ currentStreak: 20, hadNewTweets: false, tweets7d: 6, minSec: 300, maxSec: 5400 });
  assert.equal(midCap.tierKey, 'quiet');
  assert.equal(midCap.nextIntervalSec, 2700);

  const lowCap = computeNextAdaptiveState({ currentStreak: 20, hadNewTweets: false, tweets7d: 3, minSec: 300, maxSec: 5400 });
  assert.equal(lowCap.tierKey, 'dormant');
  assert.equal(lowCap.nextIntervalSec, 5400);

  // Manual /check empty poll does not increment streak or degrade interval
  const manualEmpty = computeNextAdaptiveState({
    currentStreak: 4,
    currentIntervalSec: 600,
    hadNewTweets: false,
    isManualCheck: true,
    tweets7d: 0,
    minSec: 300,
    maxSec: 5400,
  });
  assert.equal(manualEmpty.nextStreak, 4);
  assert.equal(manualEmpty.nextIntervalSec, 600);

  // Instant snap-back resets streak and interval straight to minSec
  const snap = computeNextAdaptiveState({
    currentStreak: 15,
    currentIntervalSec: 5400,
    hadNewTweets: true,
    tweets7d: 0,
    minSec: 300,
    maxSec: 5400,
  });
  assert.equal(snap.nextStreak, 0);
  assert.equal(snap.nextIntervalSec, 300);
  assert.equal(snap.tierKey, 'hot');
  assert.equal(snap.snappedBack, true);

  assert.equal(getAdaptiveTierInfo(1200, { minSec: 300, maxSec: 5400 }).label, 'Moderate');
});

test('v1.0.0 pollAccount edge cases: snap-back, deferred stats, multi-chat partial failure, no_recipients, /check, and backfill', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'HotAcc,QuietAcc',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111,-100222',
    ADMIN_USER_ID: '42',
    CRON_TICK_MINUTES: '5',
    MAX_TWEETS_PER_RUN: '1',
    SEND_DELAY_MS: '0',
    ADAPTIVE_MIN_INTERVAL_SEC: '300',
    ADAPTIVE_MAX_INTERVAL_SEC: '5400',
  };
  await initStorage(env);
  await getPollableAccounts(db, env);
  await setAccountPollMode(db, 'HotAcc', { mode: 'adaptive', initialAdaptiveIntervalSec: 300 });
  await setAccountPollMode(db, 'QuietAcc', { mode: 'adaptive', initialAdaptiveIntervalSec: 300 });

  const makeTweet = (id, user = 'HotAcc') => ({
    id,
    text: `post ${id}`,
    author: { id: '999', screen_name: user },
    media: { all: [{ type: 'photo', url: `https://pbs.twimg.com/media/${id}.jpg`, width: 1000, height: 1000 }] },
  });

  // 1) Baseline does not record daily stats or increment empty_polls_streak
  const baseRes = await pollAccount('HotAcc', db, env, {
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [makeTweet('100')] }), { status: 200 }),
  });
  assert.equal(baseRes.baseline, true);
  assert.equal((await getAccountDailyStats(db, 'HotAcc', 7)).pollsCount, 0);

  // Put HotAcc in Dormant state manually
  await recordAccountSuccess(db, 'HotAcc', { emptyPollsStreak: 15, adaptiveIntervalSec: 5400 });

  // 2) Deferred with 2 new tweets (> MAX_TWEETS_PER_RUN=1) and multi-chat partial failure:
  //    still snaps back, records daily stats, keeps next_scheduled_poll_at = NULL, and does NOT double-count deliveredTweets
  const deferredRes = await pollAccount('HotAcc', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/HotAcc/media')) {
        return new Response(JSON.stringify({ code: 200, results: [makeTweet('102'), makeTweet('101')] }), { status: 200 });
      }
      if (s.includes('api.telegram.org/bot')) {
        const body = JSON.parse(init.body);
        if (body.chat_id === '-100222') {
          return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'temporary tg error' }), { status: 500 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.equal(deferredRes.deferred, true);
  assert.equal(deferredRes.newTweetsDetected, 2);
  assert.equal(deferredRes.deliveredTweets, 1);
  assert.equal(deferredRes.failedTweets, 1);
  const hotRow = await db.prepare("SELECT empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'hotacc'").first();
  assert.equal(hotRow.empty_polls_streak, 0);
  assert.equal(hotRow.adaptive_interval_sec, 300);
  assert.equal(hotRow.next_scheduled_poll_at, null);
  const hotStats = await getAccountDailyStats(db, 'HotAcc', 7);
  assert.equal(hotStats.pollsCount, 1);
  assert.equal(hotStats.emptyPolls, 0);
  assert.equal(hotStats.newTweets, 1);
  assert.equal(hotStats.mediaDelivered, 1);
  assert.equal(hotStats.hitRatePct, 100);

  // 3) Backfill does NOT write account_daily_stats
  await pollAccount('HotAcc', db, env, {
    backfill: 1,
    sendDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('/2/profile/HotAcc/media')) {
        return new Response(JSON.stringify({ code: 200, results: [makeTweet('103')] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200 });
    },
  });
  assert.equal((await getAccountDailyStats(db, 'HotAcc', 7)).pollsCount, 1);

  // 4) Manual /check empty poll records empty stat but does NOT bump streak
  await pollAccount('HotAcc', db, env, {
    source: 'bot',
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 }),
  });
  const hotAfterManual = await db.prepare("SELECT empty_polls_streak FROM accounts WHERE account_key = 'hotacc'").first();
  assert.equal(hotAfterManual.empty_polls_streak, 0);
  const hotStats2 = await getAccountDailyStats(db, 'HotAcc', 7);
  assert.equal(hotStats2.pollsCount, 2);
  assert.equal(hotStats2.emptyPolls, 1);
  assert.equal(hotStats2.hitRatePct, 50);

  // 5) no_recipients advances next_scheduled_poll_at using adaptive_interval_sec with 0 subrequests & 0 daily stats
  await pollAccount('QuietAcc', db, env, {
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [makeTweet('200', 'QuietAcc')] }), { status: 200 }),
  });
  await recordAccountSuccess(db, 'QuietAcc', { emptyPollsStreak: 12, adaptiveIntervalSec: 5400 });
  await setChatAllowedAccounts(db, env, '-100111', ['hotacc']);
  await setChatAllowedAccounts(db, env, '-100222', ['hotacc']);
  let fetchCalled = false;
  const beforeMs = Date.now();
  const skipRes = await pollAccount('QuietAcc', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(skipRes.skipped, 'no_recipients');
  assert.equal(fetchCalled, false);
  const quietRow = await db.prepare("SELECT empty_polls_streak, next_scheduled_poll_at FROM accounts WHERE account_key = 'quietacc'").first();
  assert.equal(quietRow.empty_polls_streak, 12);
  assert.ok(Date.parse(quietRow.next_scheduled_poll_at) - beforeMs > 5000 * 1000);
  assert.equal((await getAccountDailyStats(db, 'QuietAcc', 7)).pollsCount, 0);
});

test('v1.0.0 UTC boundaries, daily stats pruning, poll_mode guard, /resume reset, commands, budget & backup compat', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'G1,A1,F1',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    TRIGGER_KEY: 'secret-key',
    CRON_TICK_MINUTES: '5',
    ADAPTIVE_MIN_INTERVAL_SEC: '300',
    ADAPTIVE_MAX_INTERVAL_SEC: '5400',
  };
  await initStorage(env);
  await getPollableAccounts(db, env);

  // 1) Exact 7-day UTC window (7 calendar days, not 8) & 35-day prune
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  assert.equal(utcDayCutoff(7, nowMs), '2026-12-18');
  await recordAccountDailyStat(db, 'A1', { newTweets: 2, mediaDelivered: 3, nowMs }); // day 0
  await recordAccountDailyStat(db, 'A1', { newTweets: 5, mediaDelivered: 5, nowMs: nowMs - 6 * 86400 * 1000 }); // day -6 (included)
  await recordAccountDailyStat(db, 'A1', { newTweets: 9, mediaDelivered: 9, nowMs: nowMs - 7 * 86400 * 1000 }); // day -7 (excluded from 7d)
  await recordAccountDailyStat(db, 'A1', { newTweets: 1, mediaDelivered: 1, nowMs: nowMs - 35 * 86400 * 1000 }); // kept by 35d prune
  await recordAccountDailyStat(db, 'A1', { newTweets: 1, mediaDelivered: 1, nowMs: nowMs - 36 * 86400 * 1000 }); // pruned
  await recordAccountDailyStat(db, 'A1', { isError: true, nowMs }); // error excluded from hit_rate denominator

  assert.equal(await getAccountTweets7d(db, 'A1', nowMs), 7);
  const a1Stats = await getAccountDailyStats(db, 'A1', 7, nowMs);
  assert.equal(a1Stats.pollsCount, 3);
  assert.equal(a1Stats.errorsCount, 1);
  assert.equal(a1Stats.emptyPolls, 0);
  assert.equal(a1Stats.hitRatePct, 100);

  const maint = await runPeriodicMaintenance(db, { force: true, nowMs });
  assert.equal(maint.dailyStatsPruned, 1);
  const day35 = utcDayString(nowMs - 35 * 86400 * 1000);
  const day36 = utcDayString(nowMs - 36 * 86400 * 1000);
  assert.ok(await db.prepare('SELECT 1 FROM account_daily_stats WHERE account_key = ? AND day_utc = ?').bind('a1', day35).first());
  assert.equal(await db.prepare('SELECT 1 FROM account_daily_stats WHERE account_key = ? AND day_utc = ?').bind('a1', day36).first(), null);

  // 2) poll_mode guard: if account switched to fixed mid-flight, adaptive recordAccountSuccess does not overwrite
  await setAccountPollMode(db, 'A1', { mode: 'fixed', intervalSec: 1800 });
  await db.prepare("UPDATE accounts SET next_scheduled_poll_at = '2099-01-01T00:00:00.000Z' WHERE account_key = 'a1'").run();
  await recordAccountSuccess(db, 'A1', {
    emptyPollsStreak: 9,
    adaptiveIntervalSec: 2700,
    nextScheduledPollAt: '2026-12-25T00:00:00.000Z',
  });
  const guarded = await db.prepare("SELECT poll_mode, empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(guarded.poll_mode, 'fixed');
  assert.equal(guarded.empty_polls_streak, 0);
  assert.equal(guarded.adaptive_interval_sec, null);
  assert.equal(guarded.next_scheduled_poll_at, '2099-01-01T00:00:00.000Z');

  // 3) /resume & re-add reset empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at while preserving poll_mode
  await setAccountPollMode(db, 'A1', { mode: 'adaptive', initialAdaptiveIntervalSec: 300 });
  await recordAccountSuccess(db, 'A1', {
    emptyPollsStreak: 12,
    adaptiveIntervalSec: 5400,
    nextScheduledPollAt: '2099-01-01T00:00:00.000Z',
  });
  await setAccountStatus(db, 'A1', 'active', { resetErrors: true });
  const resumed = await db.prepare("SELECT poll_mode, empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(resumed.poll_mode, 'adaptive');
  assert.equal(resumed.empty_polls_streak, 0);
  assert.equal(resumed.adaptive_interval_sec, null);
  assert.equal(resumed.next_scheduled_poll_at, null);

  await recordAccountSuccess(db, 'A1', { emptyPollsStreak: 6, adaptiveIntervalSec: 1200 });
  await removeTargetAccount(db, env, 'A1');
  await addTargetAccount(db, env, 'A1');
  const readded = await db.prepare("SELECT empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(readded.empty_polls_streak, 0);
  assert.equal(readded.adaptive_interval_sec, null);
  assert.equal(readded.next_scheduled_poll_at, null);

  // 4) Global isolation & /poll all adaptive|global preserves fixed
  await setAccountPollMode(db, 'F1', { mode: 'fixed', intervalSec: 900 });
  await setAccountPollMode(db, 'A1', { mode: 'adaptive', initialAdaptiveIntervalSec: 1200 });
  await db.prepare("UPDATE accounts SET next_scheduled_poll_at = '2099-06-01T00:00:00.000Z' WHERE account_key IN ('f1', 'a1')").run();
  const appliedGlobal = await applyGlobalPollInterval(db, 1800);
  assert.equal(appliedGlobal.globalCount, 1);
  assert.equal(appliedGlobal.fixedCount, 1);
  assert.equal(appliedGlobal.adaptiveCount, 1);
  const f1After = await db.prepare("SELECT poll_mode, next_scheduled_poll_at FROM accounts WHERE account_key = 'f1'").first();
  const a1After = await db.prepare("SELECT poll_mode, next_scheduled_poll_at FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(f1After.next_scheduled_poll_at, '2099-06-01T00:00:00.000Z');
  assert.equal(a1After.next_scheduled_poll_at, '2099-06-01T00:00:00.000Z');

  const bulkAdapt = await setAllNonFixedPollMode(db, 'adaptive', { globalIntervalSec: 1800, initialAdaptiveIntervalSec: 300 });
  assert.equal(bulkAdapt.updatedCount, 2);
  assert.equal(bulkAdapt.fixedCount, 1);
  const f1Mode = await db.prepare("SELECT poll_mode, poll_interval_sec FROM accounts WHERE account_key = 'f1'").first();
  assert.equal(f1Mode.poll_mode, 'fixed');
  assert.equal(f1Mode.poll_interval_sec, 900);

  // 5) calculateResourceBudget separates global/fixed/adaptive and computes estSavedPollsPct against current globalIntervalSec
  const budget = calculateResourceBudget({
    accounts: [
      { pollMode: 'global' },
      { pollMode: 'fixed', pollIntervalSec: 900 },
      { pollMode: 'adaptive', adaptiveIntervalSec: 5400 },
    ],
    globalIntervalSec: 300,
    cronTickMinutes: 5,
  });
  assert.equal(budget.globalCount, 1);
  assert.equal(budget.fixedCount, 1);
  assert.equal(budget.adaptiveCount, 1);
  assert.equal(budget.baselinePollsPerDay, 864);
  assert.ok(budget.estSavedPollsPct > 50);

  // 6) Telegram commands: /poll, /poll stats 30d, /poll stats @A1, /poll all global, /account @A1
  await recordAccountSuccess(db, 'A1', { emptyPollsStreak: 6, adaptiveIntervalSec: 1200 });
  const replies = [];
  const mockTg = async (_url, init) => {
    replies.push(JSON.parse(init.body).text);
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };
  await handleTelegramUpdate({ message: { text: '/account @A1', from: { id: 42 }, chat: { id: 42, type: 'private' } } }, env, { fetchImpl: mockTg });
  assert.ok(replies.at(-1).includes('ADAPTIVE (Moderate · 20m, streak: 6)'));

  await handleTelegramUpdate({ message: { text: '/poll stats 30d', from: { id: 42 }, chat: { id: 42, type: 'private' } } }, env, { fetchImpl: mockTg });
  assert.ok(replies.at(-1).includes('Polling Stats (30d)'));
  assert.ok(replies.at(-1).includes('Estimated savings'));

  await handleTelegramUpdate({ message: { text: '/poll stats @A1', from: { id: 42 }, chat: { id: 42, type: 'private' } } }, env, { fetchImpl: mockTg });
  assert.ok(replies.at(-1).includes('Stats for @A1'));
  assert.ok(replies.at(-1).includes('30d'));

  await handleTelegramUpdate({ message: { text: '/poll all global', from: { id: 42 }, chat: { id: 42, type: 'private' } } }, env, { fetchImpl: mockTg });
  assert.ok(replies.at(-1).includes('Switched <b>2</b> account(s) to <b>GLOBAL</b>'));
  assert.ok(replies.at(-1).includes('preserved 1 fixed'));

  // 7) Backup/Restore preserves adaptive columns, excludes account_daily_stats, and restores legacy v0.9.0 backup cleanly
  await setAccountPollMode(db, 'A1', { mode: 'adaptive', initialAdaptiveIntervalSec: 1200 });
  await recordAccountSuccess(db, 'A1', { emptyPollsStreak: 7, adaptiveIntervalSec: 1200 });
  const backup = await exportBackup(db, env);
  assert.equal('accountDailyStats' in backup, false);

  const db2 = createMemoryD1();
  await initStorage({ STATE_DB: db2, TARGET_ACCOUNTS: 'A1' });
  await restoreBackup(db2, backup);
  const restoredA1 = await db2.prepare("SELECT poll_mode, empty_polls_streak, adaptive_interval_sec FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(restoredA1.poll_mode, 'adaptive');
  assert.equal(restoredA1.empty_polls_streak, 7);
  assert.equal(restoredA1.adaptive_interval_sec, 1200);

  // Strip v1.0.0 columns to simulate v0.9.0 backup
  const legacyBackup = structuredClone(backup);
  for (const row of legacyBackup.accounts) {
    delete row.empty_polls_streak;
    delete row.adaptive_interval_sec;
  }
  await restoreBackup(db2, legacyBackup);
  const legacyRestored = await db2.prepare("SELECT empty_polls_streak, adaptive_interval_sec FROM accounts WHERE account_key = 'a1'").first();
  assert.equal(legacyRestored.empty_polls_streak, 0);
  assert.equal(legacyRestored.adaptive_interval_sec, null);
});

test('v1.0.1 regressions: total failed delivery, duplicate tweets, multi-tick deferred non-double-count, i=0 defer, UTC midnight rollover & daily stat guards', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'AccFail,AccErrOnly',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    CRON_TICK_MINUTES: '5',
    MAX_TWEETS_PER_RUN: '1',
    SEND_DELAY_MS: '0',
    ADAPTIVE_MIN_INTERVAL_SEC: '300',
    ADAPTIVE_MAX_INTERVAL_SEC: '5400',
  };
  await initStorage(env);
  await getPollableAccounts(db, env);
  await setAccountPollMode(db, 'AccFail', { mode: 'adaptive', initialAdaptiveIntervalSec: 300 });

  const makeTweet = (id, user = 'AccFail') => ({
    id,
    text: `post ${id}`,
    author: { id: '777', screen_name: user },
    media: { all: [{ type: 'photo', url: `https://pbs.twimg.com/media/${id}.jpg`, width: 1000, height: 1000 }] },
  });

  // Baseline
  await pollAccount('AccFail', db, env, {
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [makeTweet('100')] }), { status: 200 }),
  });

  // Put account in Dormant state
  await recordAccountSuccess(db, 'AccFail', { emptyPollsStreak: 12, adaptiveIntervalSec: 5400 });

  // 1) Total failed delivery (100% chats fail -> queued to retry_queue, bookmark advances)
  //    Still triggers instant snap-back, counts processedNewTweets = 1, and records hitRatePct = 100
  const failRes = await pollAccount('AccFail', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('/2/profile/AccFail/media')) {
        return new Response(JSON.stringify({ code: 200, results: [makeTweet('101')] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'tg down' }), { status: 500 });
    },
  });
  assert.equal(failRes.deliveredTweets, 0);
  assert.equal(failRes.failedTweets, 1);
  assert.equal(failRes.processedNewTweets, 1);
  const afterFailRow = await db.prepare("SELECT empty_polls_streak, adaptive_interval_sec FROM accounts WHERE account_key = 'accfail'").first();
  assert.equal(afterFailRow.empty_polls_streak, 0);
  assert.equal(afterFailRow.adaptive_interval_sec, 300);
  const afterFailStats = await getAccountDailyStats(db, 'AccFail', 7);
  assert.equal(afterFailStats.pollsCount, 1);
  assert.equal(afterFailStats.newTweets, 1);
  assert.equal(afterFailStats.emptyPolls, 0);
  assert.equal(afterFailStats.hitRatePct, 100);

  // 2) Duplicate / already-seen tweets (tweets.length > 0, candidates.length === 0) counts as empty poll
  const dupRes = await pollAccount('AccFail', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [makeTweet('101'), makeTweet('100')] }), { status: 200 }),
  });
  assert.equal(dupRes.newTweetsDetected, 0);
  assert.equal(dupRes.processedNewTweets, 0);
  const afterDupRow = await db.prepare("SELECT empty_polls_streak FROM accounts WHERE account_key = 'accfail'").first();
  assert.equal(afterDupRow.empty_polls_streak, 1);
  const afterDupStats = await getAccountDailyStats(db, 'AccFail', 7);
  assert.equal(afterDupStats.pollsCount, 2);
  assert.equal(afterDupStats.emptyPolls, 1);
  assert.equal(afterDupStats.newTweets, 1);

  // 3) Multi-tick deferred with 2 new tweets (MAX_TWEETS_PER_RUN = 1): total new_tweets = 2 (NO double-count!)
  const tick1 = await pollAccount('AccFail', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('/2/profile/AccFail/media')) {
        return new Response(JSON.stringify({ code: 200, results: [makeTweet('103'), makeTweet('102')] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 10 } }), { status: 200 });
    },
  });
  assert.equal(tick1.deferred, true);
  assert.equal(tick1.newTweetsDetected, 2);
  assert.equal(tick1.processedNewTweets, 1);

  const tick2 = await pollAccount('AccFail', db, env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('/2/profile/AccFail/media')) {
        return new Response(JSON.stringify({ code: 200, results: [makeTweet('103'), makeTweet('102')] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 11 } }), { status: 200 });
    },
  });
  assert.equal(tick2.deferred, false);
  assert.equal(tick2.newTweetsDetected, 1);
  assert.equal(tick2.processedNewTweets, 1);
  const afterMultiStats = await getAccountDailyStats(db, 'AccFail', 7);
  assert.equal(afterMultiStats.newTweets, 3); // 1 (tweet 101) + 1 (tweet 102) + 1 (tweet 103)
  assert.equal(afterMultiStats.pollsCount, 4);

  // 4) Deferred immediately at i = 0 (budget exhausted right after timeline fetch):
  //    snaps back, keeps next_scheduled_poll_at = NULL, and does NOT inflate polls_count
  await recordAccountSuccess(db, 'AccFail', { emptyPollsStreak: 12, adaptiveIntervalSec: 5400 });
  const tinyBudget = new SubrequestBudget(2); // 1 used for timeline fetch -> 1 left (< 2 required for delivery)
  const defer0 = await pollAccount('AccFail', db, env, {
    source: 'cron',
    budget: tinyBudget,
    sendDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 200, results: [makeTweet('104')] }), { status: 200 }),
  });
  assert.equal(defer0.deferred, true);
  assert.equal(defer0.newTweetsDetected, 1);
  assert.equal(defer0.processedNewTweets, 0);
  const afterDefer0Row = await db.prepare("SELECT empty_polls_streak, adaptive_interval_sec, next_scheduled_poll_at FROM accounts WHERE account_key = 'accfail'").first();
  assert.equal(afterDefer0Row.empty_polls_streak, 0);
  assert.equal(afterDefer0Row.adaptive_interval_sec, 300);
  assert.equal(afterDefer0Row.next_scheduled_poll_at, null);
  assert.equal((await getAccountDailyStats(db, 'AccFail', 7)).pollsCount, 4);

  // 5) UTC midnight rollover splits into 2 day_utc rows, isEmpty && isError guard, and quietest excludes okPolls === 0
  const dbUtc = createMemoryD1();
  await initStorage({ STATE_DB: dbUtc, TARGET_ACCOUNTS: 'RollAcc,ErrOnly' });
  await getPollableAccounts(dbUtc, { STATE_DB: dbUtc, TARGET_ACCOUNTS: 'RollAcc,ErrOnly' });
  const beforeMid = Date.parse('2026-12-24T23:59:59.000Z');
  const afterMid = Date.parse('2026-12-25T00:00:01.000Z');
  await recordAccountDailyStat(dbUtc, 'RollAcc', { isEmpty: true, nowMs: beforeMid });
  await recordAccountDailyStat(dbUtc, 'RollAcc', { newTweets: 1, mediaDelivered: 1, nowMs: afterMid });
  await recordAccountDailyStat(dbUtc, 'ErrOnly', { isEmpty: true, isError: true, nowMs: afterMid });

  const rollRows = await dbUtc.prepare("SELECT day_utc, polls_count, empty_polls, new_tweets FROM account_daily_stats WHERE account_key = 'rollacc' ORDER BY day_utc ASC").all();
  assert.equal(rollRows.results.length, 2);
  assert.equal(rollRows.results[0].day_utc, '2026-12-24');
  assert.equal(rollRows.results[1].day_utc, '2026-12-25');

  const errOnlyStats = await getAccountDailyStats(dbUtc, 'ErrOnly', 7, afterMid);
  assert.equal(errOnlyStats.pollsCount, 1);
  assert.equal(errOnlyStats.errorsCount, 1);
  assert.equal(errOnlyStats.emptyPolls, 0);
  assert.equal(errOnlyStats.hitRatePct, null);

  const summary = await getAccountDailyStatsSummary(dbUtc, 7, afterMid);
  assert.ok(summary.quietest.every((a) => a.accountKey !== 'erronly'));
  assert.ok(summary.quietest.some((a) => a.accountKey === 'rollacc'));
});

test('v1.1.0 HTTP 200 validation: valid empty vs bad schema, bot-wall, and lookupProfileDetailed mirror fallback', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    FXTWITTER_BASE_URL: 'https://primary.fx.test',
    FXEMBED_MIRROR_URLS: 'https://mirror.fx.test',
    ENABLE_SYNDICATION_FALLBACK: 'true',
    ENABLE_VXTWITTER_FALLBACK: 'true',
    RSS_FALLBACK_URL_TEMPLATES: 'https://rss.test/{username}/rss',
  };
  await initStorage(env);

  // 1) Valid empty fxtwitter ({ code: 200, results: [] }) must NOT failover and must NOT trip CB
  let mirrorCalled = false;
  const emptyFx = await fetchTimelineWithFallback('NASA', db, env, {
    fetchImpl: async (url) => {
      if (String(url).includes('mirror.fx.test')) mirrorCalled = true;
      return new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 });
    },
  });
  assert.deepEqual(emptyFx.tweets, []);
  assert.equal(mirrorCalled, false);
  assert.equal((await getProviderCircuitState(db, 'fxtwitter')).failures, 0);
  const fxMetricsAfterEmpty = (await getAllProviderMetrics(db)).fxtwitter;
  assert.equal(fxMetricsAfterEmpty.empty200Count, 1);
  assert.equal(fxMetricsAfterEmpty.badSchemaCount, 0);

  // 2) Valid empty RSS (<rss><channel/></rss>) returns empty without error
  const emptyRss = await fetchRssTimeline('NASA', ['https://rss.test/{username}/rss'], {
    fetchImpl: async () => new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 }),
  });
  assert.deepEqual(emptyRss.tweets, []);
  assert.equal(emptyRss.isEmpty200, true);

  // 3) FxTwitter HTTP 200 bad schema ({} and { code: 200, results: null }) -> FX_BAD_SCHEMA + failover + bad_schema_count
  const validMirrorTweet = {
    code: 200,
    results: [
      {
        id: '9001',
        text: 'ok from mirror',
        author: { screen_name: 'NASA', id: '11348282' },
        media: { photos: [{ id: 'p1', type: 'photo', url: 'https://pbs.twimg.com/media/abc.jpg' }] },
      },
    ],
  };
  const badSchemaFallback = await fetchTimelineWithFallback('NASA', db, env, {
    fetchImpl: async (url) => {
      if (String(url).includes('primary.fx.test')) {
        return new Response(JSON.stringify({ code: 200, results: null }), { status: 200 });
      }
      return new Response(JSON.stringify(validMirrorTweet), { status: 200 });
    },
  });
  assert.equal(badSchemaFallback.provider, 'fxembed_mirror');
  assert.equal(badSchemaFallback.tweets.length, 1);
  assert.equal((await getProviderCircuitState(db, 'fxtwitter')).failures, 1);
  assert.equal((await getAllProviderMetrics(db)).fxtwitter.badSchemaCount, 1);

  // 4) lookupProfileDetailed rejects bad schema and falls over to mirror
  const lookup = await lookupProfileDetailed('NASA', {
    baseUrls: ['https://primary.fx.test', 'https://mirror.fx.test'],
    maxAttempts: 1,
    baseDelayMs: 0,
    fetchImpl: async (url) => {
      if (String(url).includes('primary.fx.test')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response(JSON.stringify(validMirrorTweet), { status: 200 });
    },
  });
  assert.equal(lookup.status, 'ok');
  assert.equal(lookup.user.screen_name, 'NASA');

  // 5) syndication_tl bot-wall (missing __NEXT_DATA__) -> SYND_BOT_WALL & opens CB (threshold=2, cooldown >= 30m)
  await assert.rejects(
    () => fetchSyndicationTimeline('NASA', { fetchImpl: async () => new Response('<html>bot wall</html>', { status: 200 }) }),
    (err) => err.errorCode === ErrorCodes.SYND_BOT_WALL
  );
  for (let i = 0; i < 2; i++) {
    await fetchTimelineWithFallback('NASA', db, { ...env, FXEMBED_MIRROR_URLS: '', RSS_FALLBACK_URL_TEMPLATES: '' }, {
      fetchImpl: async (url) => {
        if (String(url).includes('syndication.twitter.com')) {
          return new Response('<html>challenge</html>', { status: 200 });
        }
        return new Response('err', { status: 503 });
      },
    }).catch(() => {});
  }
  const syndCb = await getProviderCircuitState(db, 'syndication_tl');
  assert.equal(syndCb.state, 'open');
  assert.ok(Date.parse(syndCb.openUntil) - Date.now() >= 29 * 60 * 1000);

  // 6) vxtwitter & syndication_tweet bad JSON / missing ID -> VX_BAD_JSON / SYND_BAD_JSON, while text-only & tombstone are clean
  await assert.rejects(
    () => fetchVxTwitterStatusDetailed('NASA', '123', { fetchImpl: async () => new Response('not-json', { status: 200 }) }),
    (err) => err.errorCode === ErrorCodes.VX_BAD_JSON
  );
  await assert.rejects(
    () => fetchVxTwitterStatusDetailed('NASA', '123', { fetchImpl: async () => new Response('{}', { status: 200 }) }),
    (err) => err.errorCode === ErrorCodes.VX_BAD_JSON
  );
  const vxTextOnly = await fetchVxTwitterStatusDetailed('NASA', '123', {
    fetchImpl: async () => new Response(JSON.stringify({ tweetID: '123', text: 'no media', media_extended: [] }), { status: 200 }),
  });
  assert.equal(vxTextOnly.status, 'no_media');

  await assert.rejects(
    () => fetchSyndicationStatusDetailed('123', { fetchImpl: async () => new Response('<html>nope</html>', { status: 200 }) }),
    (err) => err.errorCode === ErrorCodes.SYND_BAD_JSON
  );
  const syndTombstone = await fetchSyndicationStatusDetailed('123', {
    fetchImpl: async () => new Response(JSON.stringify({ __typename: 'TweetTombstone' }), { status: 200 }),
  });
  assert.equal(syndTombstone.status, 'not_found');

  // 7) Invalid RSS XML throws RSS_BAD_XML
  await assert.rejects(
    () => fetchRssTimeline('NASA', ['https://rss.test/{username}/rss'], { fetchImpl: async () => new Response('<html>blocked</html>', { status: 200 }) }),
    (err) => err.errorCode === ErrorCodes.RSS_BAD_XML
  );

  // 8) Single tweet failover: fxtwitter bad schema -> vxtwitter bad JSON -> syndication_tweet ok
  const db2 = createMemoryD1();
  await initStorage({ STATE_DB: db2 });
  const env2 = { ...env, STATE_DB: db2, FXEMBED_MIRROR_URLS: '' };
  const singleRes = await fetchSingleTweetDetailed('NASA', '555', db2, env2, {
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('primary.fx.test')) return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      if (s.includes('vxtwitter.com')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(
        JSON.stringify({
          id_str: '555',
          text: 'from synd',
          user: { screen_name: 'NASA', id_str: '1' },
          mediaDetails: [{ id_str: 'm1', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/synd.jpg' }],
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(singleRes.status, 'ok');
  assert.equal(singleRes.provider, 'syndication_tweet');
  assert.equal((await getAllProviderMetrics(db2)).fxtwitter.badSchemaCount, 1);
  assert.equal((await getAllProviderMetrics(db2)).vxtwitter.badSchemaCount, 1);
});

test('v1.1.0 RSS pending hydration, Persist-Before-Bookmark (P0), text-only exclusion & anti-starvation budget (P1)', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    FXTWITTER_BASE_URL: 'https://fx.test',
    ENABLE_SYNDICATION_FALLBACK: 'false',
    ENABLE_VXTWITTER_FALLBACK: 'false',
    RSS_FALLBACK_URL_TEMPLATES: 'https://rss.test/{username}',
    MAX_SUBREQUESTS_PER_RUN: '40',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);
  await addTargetAccount(db, env, 'NASA');
  await recordAccountSuccess(db, 'NASA', { lastTweetId: '100' });

  // 1) RSS returns 8 newer IDs (101..108) with maxHydrate=2 -> 2 hydrated, 6 queued to pendingIds; text-only not queued
  const rssXml = `<rss><channel>${[108, 107, 106, 105, 104, 103, 102, 101, 99]
    .map((id) => `<item><link>https://x.com/NASA/status/${id}</link></item>`)
    .join('')}</channel></rss>`;
  const rssRes = await fetchRssTimeline('NASA', ['https://rss.test/{username}'], {
    maxHydrate: 2,
    stopBeforeId: '100',
    fetchImpl: async () => new Response(rssXml, { status: 200 }),
    hydrateFn: async (_u, id) => {
      if (id === '108') {
        return {
          status: 'ok',
          tweet: {
            tweetId: '108',
            username: 'NASA',
            authorUsername: 'NASA',
            text: 'photo',
            url: 'https://x.com/NASA/status/108',
            media: [{ mediaId: 'm108', type: 'photo', url: 'https://pbs.twimg.com/media/108.jpg' }],
          },
        };
      }
      if (id === '107') return { status: 'no_media', tweet: null };
      return { status: 'transient_error', errorCode: ErrorCodes.FX_5XX, error: 'boom' };
    },
  });
  assert.equal(rssRes.tweets.length, 1);
  assert.equal(rssRes.tweets[0].tweetId, '108');
  // 107 is no_media (excluded), 99 is older than stopBeforeId (excluded), remaining 106..101 (6 IDs) are pending
  assert.deepEqual(
    rssRes.pendingIds.map((p) => p.tweetId),
    ['106', '105', '104', '103', '102', '101']
  );

  // 2) Persist-Before-Bookmark: if INSERT INTO pending_tweets fails, accounts.last_tweet_id MUST NOT advance!
  await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 2, cooldownSeconds: 600 });
  await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 2, cooldownSeconds: 600 });
  const failingDb = {
    prepare(sql) {
      if (/INSERT\s+OR\s+IGNORE\s+INTO\s+pending_tweets/i.test(sql)) {
        return {
          bind() {
            return {
              async run() {
                throw new Error('D1 pending write failed');
              },
            };
          },
        };
      }
      return db.prepare(sql);
    },
    async batch(stmts) {
      for (const s of stmts) {
        if (!s || typeof s.run !== 'function') throw new Error('D1 pending batch write failed');
      }
      return db.batch(stmts);
    },
  };
  await assert.rejects(
    () =>
      pollAccount('NASA', failingDb, env, {
        sendDelayMs: 0,
        fetchImpl: async (url) => {
          if (String(url).includes('rss.test')) return new Response(rssXml, { status: 200 });
          if (String(url).includes('api.telegram.org')) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
          return new Response('err', { status: 503 });
        },
      }),
    /D1 pending/i
  );
  const accAfterFail = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'nasa'").first();
  assert.equal(accAfterFail.last_tweet_id, '100', 'Bookmark must NOT advance when pending_tweets enqueue fails');

  // 3) Anti-starvation budget (P1): Retry queue full + Pending queue full + Due account -> Live Polling still runs!
  const dbStarve = createMemoryD1();
  const envStarve = {
    STATE_DB: dbStarve,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    FXTWITTER_BASE_URL: 'https://fx.test',
    ENABLE_SYNDICATION_FALLBACK: 'false',
    ENABLE_VXTWITTER_FALLBACK: 'false',
    MAX_SUBREQUESTS_PER_RUN: '40',
    SEND_DELAY_MS: '0',
  };
  await initStorage(envStarve);
  await addTargetAccount(dbStarve, envStarve, 'NASA');
  await recordAccountSuccess(dbStarve, 'NASA', { lastTweetId: '50' });
  for (let i = 1; i <= 6; i++) {
    await upsertRetryItem(dbStarve, {
      tweetId: String(200 + i),
      accountKey: 'nasa',
      payload: {
        tweetId: String(200 + i),
        username: 'NASA',
        authorUsername: 'NASA',
        text: `retry ${i}`,
        url: `https://x.com/NASA/status/${200 + i}`,
        media: [{ mediaId: `rm${i}`, type: 'photo', url: `https://pbs.twimg.com/media/r${i}.jpg` }],
      },
      errorCode: 'TG_5XX',
      error: 'temp',
    });
    await enqueuePendingTweets(dbStarve, [{ tweetId: String(300 + i), accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);
  }
  await dbStarve.prepare("UPDATE retry_queue SET next_retry_at = '2020-01-01T00:00:00Z'").run();
  await dbStarve.prepare("UPDATE pending_tweets SET next_retry_at = '2020-01-01T00:00:00Z'").run();

  let livePolled = false;
  const runOut = await runPoll(envStarve, {
    sendDelayMs: 0,
    ignoreSchedule: true,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('/2/profile/NASA/media')) {
        livePolled = true;
        return new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 });
      }
      if (s.includes('/NASA/status/')) {
        const tid = s.split('/').pop();
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: tid,
              text: 'hydrated',
              author: { screen_name: 'NASA', id: '1' },
              media: { photos: [{ id: `pm${tid}`, type: 'photo', url: `https://pbs.twimg.com/media/p${tid}.jpg` }] },
            },
          }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    },
  });
  assert.equal(runOut.retryOut.processed, 3, 'Retry queue must be capped at 3 items when accounts are due');
  assert.equal(runOut.pendingOut.processed, 3, 'Pending queue must be capped at 3 items when accounts are due');
  assert.equal(livePolled, true, 'Live polling must NOT be starved by Retry + Pending queues');
});

test('v1.1.0 zero-auth static scan and /providers shadow dry-run', async () => {
  // 1) Zero-auth static scan across all files in cloudflare_worker/src
  const forbiddenPatterns = [
    /\bSet-Cookie\b/i,
    /\bX-Guest-Token\b/i,
    /\bauth_token\b/i,
    /\bct0\b/,
    /\bX_COOKIE\b/,
    /\bTWITTER_BEARER_TOKEN\b/,
    /\bX_PASSWORD\b/,
    /api\.twitter\.com\/2\//i,
    /api\.x\.com\/2\//i,
    /['"`]Cookie['"`]\s*:/i,
  ];
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  for (const file of walk(path.join(WORKER_ROOT, 'src'))) {
    const src = fs.readFileSync(file, 'utf8');
    for (const re of forbiddenPatterns) {
      assert.ok(!re.test(src), `Zero-Auth violation (${re}) in ${path.relative(WORKER_ROOT, file)}`);
    }
  }

  // 2) /providers shadow @NASA runs dry-run (0 media sent, 0 sent_media rows, 0 CB changes)
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    FXTWITTER_BASE_URL: 'https://fx.test',
    FXEMBED_MIRROR_URLS: '',
    ENABLE_SYNDICATION_FALLBACK: 'true',
  };
  await initStorage(env);

  const tgMethods = [];
  const syndHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        timeline: {
          entries: [
            {
              content: {
                tweet: {
                  id_str: '10',
                  text: 'shared',
                  user: { screen_name: 'NASA', id_str: '1' },
                  mediaDetails: [{ id_str: 'm10', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/10.jpg' }],
                },
              },
            },
            {
              content: {
                tweet: {
                  id_str: '11',
                  text: 'only shadow',
                  user: { screen_name: 'NASA', id_str: '1' },
                  mediaDetails: [{ id_str: 'm11', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/11.jpg' }],
                },
              },
            },
          ],
        },
      },
    },
  })}</script>`;

  const botRes = await handleTelegramUpdate(
    { message: { text: '/providers shadow @NASA', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    {
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('fx.test')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [
                {
                  id: '10',
                  text: 'shared',
                  author: { screen_name: 'NASA', id: '1' },
                  media: { photos: [{ id: 'm10', type: 'photo', url: 'https://pbs.twimg.com/media/10.jpg' }] },
                },
                {
                  id: '12',
                  text: 'only primary',
                  author: { screen_name: 'NASA', id: '1' },
                  media: { photos: [{ id: 'm12', type: 'photo', url: 'https://pbs.twimg.com/media/12.jpg' }] },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (s.includes('syndication.twitter.com')) return new Response(syndHtml, { status: 200 });
        if (s.includes('api.telegram.org')) {
          const method = s.split('/').pop();
          tgMethods.push(method);
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        }
        return new Response('err', { status: 500 });
      },
    }
  );
  assert.equal(botRes.handled, true);
  assert.equal(botRes.diff.matchedCount, 1);
  assert.deepEqual(botRes.diff.missingInShadow, ['12']);
  assert.deepEqual(botRes.diff.missingInPrimary, ['11']);
  assert.deepEqual(tgMethods, ['sendMessage'], 'Shadow mode must send 0 Telegram media messages');
  assert.equal((await db.prepare('SELECT COUNT(*) AS cnt FROM sent_media').first()).cnt, 0);
  assert.equal(Object.keys(await getAllProviderMetrics(db)).length, 0);
});

test('v1.1.0 extra 8 edge-case guarantees: partial multi-chat, atomic claim, retry_queue DB error, paused idle, 404 endpoint, shadow timeout, metrics DB error & DLQ restore', async () => {
  // #1 Tweet sent to Channel A but Channel B fails -> NOT marked globally complete
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111,-100222',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    await enqueuePendingTweets(db, [{ tweetId: '701', accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);

    await processPendingHydrations(db, env, {
      sendDelayMs: 0,
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes('/NASA/status/701')) {
          return new Response(
            JSON.stringify({
              code: 200,
              tweet: {
                id: '701',
                text: 'multi',
                author: { screen_name: 'NASA', id: '1' },
                media: { photos: [{ id: 'm701', type: 'photo', url: 'https://pbs.twimg.com/media/701.jpg' }] },
              },
            }),
            { status: 200 }
          );
        }
        if (s.includes('api.telegram.org')) {
          const body = JSON.parse(String(init?.body || '{}'));
          if (String(body.chat_id) === '-100111') {
            return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'Internal error' }), { status: 500 });
        }
        return new Response('err', { status: 500 });
      },
    });
    const sentRows = (await db.prepare("SELECT chat_id, status FROM sent_media WHERE tweet_id = '701'").all()).results;
    assert.equal(sentRows.length, 1);
    assert.equal(sentRows[0].chat_id, '-100111');
    const retryRow = await db.prepare("SELECT tweet_id FROM retry_queue WHERE tweet_id = '701'").first();
    assert.ok(retryRow, 'Channel B failure must remain queued in retry_queue');
    assert.equal(await getPendingTweetsCount(db), 0);
  }

  // #2 Two concurrent Cron workers claiming the same pending ID -> only one claims & processes
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    await enqueuePendingTweets(db, [{ tweetId: '702', accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);

    let hydrateCalls = 0;
    let tgCalls = 0;
    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes('/NASA/status/702')) {
        hydrateCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: '702',
              text: 'once',
              author: { screen_name: 'NASA', id: '1' },
              media: { photos: [{ id: 'm702', type: 'photo', url: 'https://pbs.twimg.com/media/702.jpg' }] },
            },
          }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org')) {
        tgCalls++;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    };

    const [a, b] = await Promise.all([
      processPendingHydrations(db, env, { fetchImpl: mockFetch, claimOwner: 'cronA', sendDelayMs: 0 }),
      processPendingHydrations(db, env, { fetchImpl: mockFetch, claimOwner: 'cronB', sendDelayMs: 0 }),
    ]);
    assert.equal(a.processed + b.processed, 1);
    assert.equal(hydrateCalls, 1);
    assert.equal(tgCalls, 1);
  }

  // #3 Telegram fails AND writing retry_queue fails -> pending_tweets MUST NOT be deleted
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    await enqueuePendingTweets(db, [{ tweetId: '703', accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);

    const brokenRetryDb = {
      prepare(sql) {
        if (/INSERT\s+INTO\s+retry_queue/i.test(sql)) {
          return {
            bind() {
              return {
                async run() {
                  throw new Error('retry_queue write boom');
                },
              };
            },
          };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };

    const out = await processPendingHydrations(brokenRetryDb, env, {
      sendDelayMs: 0,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/NASA/status/703')) {
          return new Response(
            JSON.stringify({
              code: 200,
              tweet: {
                id: '703',
                text: 'fail both',
                author: { screen_name: 'NASA', id: '1' },
                media: { photos: [{ id: 'm703', type: 'photo', url: 'https://pbs.twimg.com/media/703.jpg' }] },
              },
            }),
            { status: 200 }
          );
        }
        if (s.includes('api.telegram.org')) {
          return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'TG down' }), { status: 500 });
        }
        return new Response('err', { status: 500 });
      },
    });
    assert.ok(out.failed >= 1);
    const stillPending = await db.prepare("SELECT tweet_id, claimed_until FROM pending_tweets WHERE tweet_id = '703'").first();
    assert.ok(stillPending, 'pending_tweets row must NOT be deleted when retry_queue write fails');
    assert.equal(stillPending.claimed_until, null, 'claim should be released so future runs can retry');
  }

  // #4 Paused account with due pending tweet -> not hydrated AND Idle Fast Path stays idle
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    await setAccountStatus(db, 'NASA', 'paused');
    await enqueuePendingTweets(db, [{ tweetId: '704', accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);
    await db.prepare("UPDATE pending_tweets SET next_retry_at = '2020-01-01T00:00:00Z'").run();

    const work = await hasPendingCronWork(db);
    assert.equal(work.idle, true, 'Paused account pending tweet must NOT wake Cron out of Idle Fast Path');
    assert.equal((await getDuePendingTweets(db, 5)).length, 0);
    const out = await processPendingHydrations(db, env, {
      fetchImpl: async () => {
        throw new Error('Should not fetch for paused account');
      },
    });
    assert.equal(out.processed, 0);
    assert.equal(await getPendingTweetsCount(db), 1);
  }

  // #5 Upstream HTTP 404 due to missing endpoint -> UPSTREAM_404_ENDPOINT, NOT treated as deleted tweet
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_VXTWITTER_FALLBACK: 'true',
      ENABLE_SYNDICATION_FALLBACK: 'true',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    await enqueuePendingTweets(db, [{ tweetId: '705', accountKey: 'nasa', username: 'NASA', sourceProvider: 'rss' }]);

    await assert.rejects(
      () =>
        fetchSingleStatusDetailed('NASA', '705', {
          baseUrls: ['https://fx.test'],
          maxAttempts: 1,
          baseDelayMs: 0,
          fetchImpl: async () => new Response('<html>404 Not Found</html>', { status: 404 }),
        }),
      (err) => err.errorCode === ErrorCodes.UPSTREAM_404_ENDPOINT
    );

    const out = await processPendingHydrations(db, env, {
      fetchImpl: async () => new Response('Cannot GET /status/705', { status: 404 }),
    });
    assert.equal(out.dropped, 0);
    assert.equal(out.failed, 1);
    const row = await db.prepare("SELECT retry_count, last_error_code FROM pending_tweets WHERE tweet_id = '705'").first();
    assert.ok(row, 'Pending tweet must stay queued on endpoint 404');
    assert.equal(row.retry_count, 1);
    assert.equal(row.last_error_code, ErrorCodes.UPSTREAM_404_ENDPOINT);
  }

  // #6 Shadow provider timeout -> Primary still returns normal results
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'true',
    };
    await initStorage(env);
    const diff = await runProviderShadowDiff('NASA', db, env, {
      shadowProvider: 'syndication_tl',
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        if (String(url).includes('syndication.twitter.com')) {
          const err = new Error('The operation timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        return new Response(
          JSON.stringify({
            code: 200,
            results: [
              {
                id: '801',
                text: 'primary ok',
                author: { screen_name: 'NASA', id: '1' },
                media: { photos: [{ id: 'm801', type: 'photo', url: 'https://pbs.twimg.com/media/801.jpg' }] },
              },
            ],
          }),
          { status: 200 }
        );
      },
    });
    assert.equal(diff.primary.ok, true);
    assert.deepEqual(diff.primary.ids, ['801']);
    assert.equal(diff.shadow.ok, false);
    assert.equal(diff.shadow.errorCode, ErrorCodes.FX_TIMEOUT);
  }

  // #7 provider_metrics D1 write failure -> does not break successful fetch AND does not mask primary error
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
    };
    await initStorage(env);
    const failingMetricDb = {
      prepare(sql) {
        if (/INSERT\s+INTO\s+provider_metrics/i.test(sql)) {
          return {
            bind() {
              return {
                async run() {
                  throw new Error('metrics write failed');
                },
              };
            },
          };
        }
        return db.prepare(sql);
      },
      batch: (stmts) => db.batch(stmts),
    };

    const okRes = await fetchTimelineWithFallback('NASA', failingMetricDb, env, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            code: 200,
            results: [
              {
                id: '901',
                text: 'ok',
                author: { screen_name: 'NASA', id: '1' },
                media: { photos: [{ id: 'm901', type: 'photo', url: 'https://pbs.twimg.com/media/901.jpg' }] },
              },
            ],
          }),
          { status: 200 }
        ),
    });
    assert.equal(okRes.tweets.length, 1);

    await assert.rejects(
      () =>
        fetchTimelineWithFallback('NASA', failingMetricDb, env, {
          fetchImpl: async () => new Response('down', { status: 503 }),
        }),
      (err) => err.errorCode === ErrorCodes.FX_5XX
    );
  }

  // #8 Pending moves to DLQ then /retry -> restores full source_provider, account_key, username, discovered_at & hydration state
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'NASA');
    const discoveredAt = '2026-12-20T01:02:03.000Z';
    await enqueuePendingTweets(db, [
      {
        tweetId: '708',
        accountKey: 'nasa',
        username: 'NASA',
        sourceProvider: 'rss',
        discoveredAt,
      },
    ]);

    const item = (await getDuePendingTweets(db, 5))[0];
    let lastRes;
    for (let i = 0; i < 5; i++) {
      lastRes = await recordPendingTweetFailure(db, item, {
        errorCode: ErrorCodes.FX_5XX,
        error: 'still failing',
        maxRetries: 5,
      });
    }
    assert.equal(lastRes.movedToDlq, true);
    assert.equal(await getPendingTweetsCount(db), 0);

    const requeued = await requeueDeadLetter(db, '708');
    assert.equal(requeued, 1);
    const restored = await db.prepare("SELECT * FROM pending_tweets WHERE tweet_id = '708'").first();
    assert.ok(restored, 'Requeued hydration DLQ item must return to pending_tweets, NOT retry_queue');
    assert.equal(restored.source_provider, 'rss');
    assert.equal(restored.account_key, 'nasa');
    assert.equal(restored.username, 'NASA');
    assert.equal(restored.discovered_at, discoveredAt);
    assert.equal(restored.retry_count, 0);
    assert.equal(restored.claimed_by, null);
    assert.equal((await db.prepare("SELECT COUNT(*) AS cnt FROM retry_queue WHERE tweet_id = '708'").first()).cnt, 0);

    // Backup/restore preserves pendingTweets
    const backup = await exportBackup(db, env);
    assert.equal(backup.pendingTweets.length, 1);
    const dbCopy = createMemoryD1();
    await initStorage({ STATE_DB: dbCopy });
    await restoreBackup(dbCopy, backup);
    assert.equal(await getPendingTweetsCount(dbCopy), 1);
  }
});

test('v1.1.1 hotfix regressions: multi-page empty page 1 preserves page 0 tweets, /backfill new account, JSON {code:404} classification & empty200 accuracy', async () => {
  const makeMediaTweet = (id) => ({
    id: String(id),
    text: `tweet ${id}`,
    author: { screen_name: '_toTanaka', id: '999' },
    media: { photos: [{ id: `p${id}`, type: 'photo', url: `https://pbs.twimg.com/media/${id}.jpg` }] },
  });

  // 1) fetchUserMediaWithCursor with maxPages=2: page 0 returns 3 tweets + cursor, page 1 returns results: []
  const multiPage = await fetchUserMediaWithCursor('_toTanaka', {
    maxPages: 2,
    baseUrl: 'https://fx.test',
    baseDelayMs: 0,
    maxAttempts: 1,
    fetchImpl: async (url) => {
      if (String(url).includes('cursor=page2')) {
        return new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          code: 200,
          results: [makeMediaTweet(303), makeMediaTweet(302), makeMediaTweet(301)],
          cursor: { bottom: 'page2' },
        }),
        { status: 200 }
      );
    },
  });
  assert.equal(multiPage.tweets.length, 3, 'Empty page 1 must NOT discard tweets collected on page 0');
  assert.deepEqual(multiPage.tweets.map((t) => t.tweetId), ['303', '302', '301']);
  assert.equal(multiPage.pagesFetched, 2);
  assert.equal(multiPage.isEmpty200, false);

  // 2) pollAccount backfill=2 on a newly added account (isNew=true) with 5 tweets on page 0 and empty page 1
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: '_toTanaka',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    FXTWITTER_BASE_URL: 'https://fx.test',
    ENABLE_SYNDICATION_FALLBACK: 'false',
    ENABLE_VXTWITTER_FALLBACK: 'false',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);
  await addTargetAccount(db, env, '_toTanaka');

  const sentIds = [];
  const bfRes = await pollAccount('_toTanaka', db, env, {
    backfill: 2,
    sendDelayMs: 0,
    fetchImpl: async (url, init) => {
      const s = String(url);
      if (s.includes('/2/profile/_toTanaka/media')) {
        if (s.includes('cursor=end')) {
          return new Response(JSON.stringify({ code: 200, results: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            code: 200,
            results: [makeMediaTweet(505), makeMediaTweet(504), makeMediaTweet(503), makeMediaTweet(502), makeMediaTweet(501)],
            cursor: { bottom: 'end' },
          }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const m = /status\/(\d+)/.exec(String(body.caption || ''));
        if (m) sentIds.push(m[1]);
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentIds.length } }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    },
  });
  assert.equal(bfRes.fetched, 5);
  assert.equal(bfRes.deliveredTweets, 2);
  assert.deepEqual(sentIds, ['504', '505']);
  const accRow = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = '_totanaka'").first();
  assert.equal(accRow.last_tweet_id, '505');

  // 3) JSON { code: 404 } without message -> confirmed not_found (NOT UPSTREAM_404_ENDPOINT)
  const nfRes = await fetchSingleStatusDetailed('_toTanaka', '999999', {
    baseUrls: ['https://fx.test'],
    maxAttempts: 1,
    baseDelayMs: 0,
    fetchImpl: async () => new Response(JSON.stringify({ code: 404 }), { status: 404 }),
  });
  assert.equal(nfRes.status, 'not_found');

  // 4) Non-empty FxTwitter results containing only text tweets (0 media) must NOT increment empty200Count
  const dbEmpty = createMemoryD1();
  const envEmpty = {
    STATE_DB: dbEmpty,
    TARGET_ACCOUNTS: 'NASA',
    FXTWITTER_BASE_URL: 'https://fx.test',
    ENABLE_SYNDICATION_FALLBACK: 'false',
  };
  await initStorage(envEmpty);
  const textOnlyPage = await fetchTimelineWithFallback('NASA', dbEmpty, envEmpty, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: 200,
          results: [{ id: '601', text: 'text only tweet', author: { screen_name: 'NASA', id: '1' } }],
        }),
        { status: 200 }
      ),
  });
  assert.equal(textOnlyPage.tweets.length, 0);
  const m = (await getAllProviderMetrics(dbEmpty)).fxtwitter;
  assert.equal(m.empty200Count, 0, 'Text-only non-empty page must NOT be counted as empty_200');
});

test('v1.1.2 provider CB UX: remaining cooldown display, /providers reset (cmd & button), and /check circuit_open handling', async () => {
  // 1) formatCircuitWait formatting
  const baseMs = Date.parse('2026-12-25T05:00:00.000Z');
  assert.equal(formatCircuitWait('2026-12-25T05:00:00.000Z', baseMs), '0s');
  assert.equal(formatCircuitWait('2026-12-25T05:00:45.000Z', baseMs), '45s');
  assert.equal(formatCircuitWait('2026-12-25T05:05:00.000Z', baseMs), '5m');
  assert.equal(formatCircuitWait('2026-12-25T05:05:30.000Z', baseMs), '5m 30s');

  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    ENABLE_SYNDICATION_FALLBACK: 'true',
    SEND_DELAY_MS: '0',
  };
  await initStorage(env);

  // Open both timeline circuits
  for (let i = 0; i < 3; i++) {
    await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 3, cooldownSeconds: 600 });
  }
  for (let i = 0; i < 2; i++) {
    await recordProviderCircuitFailure(db, 'syndication_tl', { threshold: 2, cooldownSeconds: 1800 });
  }

  // 2) fetchTimelineWithFallback CIRCUIT_OPEN includes openUntil, remaining wait, and /providers reset hint
  await assert.rejects(
    () => fetchTimelineWithFallback('NASA', db, env),
    (err) =>
      err.errorCode === ErrorCodes.CIRCUIT_OPEN &&
      Boolean(err.openUntil) &&
      /reopens in \d+[ms]/.test(err.message) &&
      err.message.includes('/providers reset')
  );

  // 3) /providers displays remaining wait time and inline Reset all CBs button
  const sentMessages = [];
  const mockTgFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    sentMessages.push({ method: String(url).split('/').pop(), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: sentMessages.length } }), { status: 200 });
  };
  await handleTelegramUpdate(
    { message: { text: '/providers', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockTgFetch }
  );
  const provMsg = sentMessages[sentMessages.length - 1].body;
  assert.match(provMsg.text, /reopens in ~.+ \(at /);
  assert.equal(provMsg.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data, 'pv:rs:all');

  // 4) /check when all circuits are open reports CB wait message instead of "Check done"
  await handleTelegramUpdate(
    { message: { text: '/check', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockTgFetch, runPollFn: runPoll, pollAccountFn: pollAccount }
  );
  const checkEdit = sentMessages.find((m) => m.method === 'editMessageText');
  assert.ok(checkEdit, 'Expected /check to edit status message');
  assert.match(checkEdit.body.text, /CB open|open circuit/i);
  assert.match(checkEdit.body.text, /Reset CB/i);
  assert.equal(checkEdit.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data, 'pv:rs:ck:_all');

  // 5) /providers reset fxtwitter resets only fxtwitter; invalid name rejected; /providers reset all resets remaining
  const invalidRes = await handleTelegramUpdate(
    { message: { text: '/providers reset unknown_src', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockTgFetch }
  );
  assert.equal(invalidRes.ok, false);

  const singleReset = await handleTelegramUpdate(
    { message: { text: '/providers reset fxtwitter', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: mockTgFetch }
  );
  assert.equal(singleReset.ok, true);
  assert.equal((await getProviderCircuitState(db, 'fxtwitter')).state, 'closed');
  assert.equal((await getProviderCircuitState(db, 'syndication_tl')).state, 'open');

  // 6) Inline button callback pv:rs:all resets syndication_tl too and removes button
  const cbRes = await handleTelegramUpdate(
    {
      callback_query: {
        id: 'cb_pv_1',
        from: { id: 42 },
        data: 'pv:rs:all',
        message: { message_id: 99, chat: { id: 42, type: 'private' } },
      },
    },
    env,
    { fetchImpl: mockTgFetch }
  );
  assert.equal(cbRes.updated, true);
  assert.equal((await getProviderCircuitState(db, 'syndication_tl')).state, 'closed');
  const cbEdit = sentMessages.filter((m) => m.method === 'editMessageText').pop();
  assert.equal(cbEdit.body.reply_markup, undefined);
});

test('v1.1.3 legacy wildcard dedup & force backfill, provider resilience, CB per-run cap/escalation, backfill UX & safety guardrails', async () => {
  // 1) Legacy wildcard '*' dedup: poll still skips, backfill delivers to concrete channel, force resends even exact
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'sanjiaoyuan',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-1005608372601',
      ADMIN_USER_ID: '42',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await db
      .prepare(
        `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
         VALUES ('2133797410954690621', 'm1', '*', 'sanjiaoyuan', 'sent', '2026-12-20T16:48:39.322Z')`
      )
      .run();
    const tweet = {
      tweetId: '2133797410954690621',
      media: [{ mediaId: 'm1', type: 'photo', url: 'https://pbs.twimg.com/media/m1.jpg' }],
    };
    const pollPending = await getPendingMediaByChat(db, tweet, ['-1005608372601'], { mode: 'poll' });
    assert.deepEqual(pollPending, {}, 'poll mode must still skip legacy wildcard sent rows');

    const bfPending = await getPendingMediaByChat(db, tweet, ['-1005608372601'], { mode: 'backfill' });
    assert.equal(bfPending['-1005608372601']?.length, 1, 'backfill must deliver when concrete chat has no exact row');

    // Once delivered to concrete channel, normal backfill skips it, force resends it
    await db
      .prepare(
        `INSERT INTO sent_media (tweet_id, media_id, chat_id, account_key, status, created_at)
         VALUES ('2133797410954690621', 'm1', '-1005608372601', 'sanjiaoyuan', 'sent', '2026-12-25T11:00:00.000Z')`
      )
      .run();
    const bfExactSkip = await getPendingMediaByChat(db, tweet, ['-1005608372601'], { mode: 'backfill' });
    assert.deepEqual(bfExactSkip, {}, 'backfill must skip exact already-sent rows for that channel');

    const bfForce = await getPendingMediaByChat(db, tweet, ['-1005608372601'], { mode: 'backfill', force: true });
    assert.equal(bfForce['-1005608372601']?.length, 1, 'force backfill must resend even exact already-sent rows');
  }

  // 2) FX_403_TRANSIENT: 1x inline retry succeeds, skips probeOnce when recently succeeded, SYND_429 does not overwrite primaryErr, protected skips syndication_tl
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'pubacc,protacc',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'true',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    // Retry 1x on transient 403 succeeds
    let mediaHits = 0;
    const retryOk = await fetchTimelineWithFallback(
      {
        accountKey: 'pubacc',
        username: 'pubacc',
        status: 'active',
        lastSuccessAt: new Date().toISOString(),
        consecutiveErrors: 0,
      },
      db,
      env,
      {
        interactive: true,
        baseDelayMs: 0,
        fetchImpl: async (url) => {
          if (String(url).includes('/media')) {
            mediaHits++;
            if (mediaHits === 1) return new Response('', { status: 403 });
            return new Response(
              JSON.stringify({
                code: 200,
                results: [
                  {
                    id: '11',
                    text: 'recovered',
                    author: { screen_name: 'pubacc', id: '1' },
                    media: { all: [{ type: 'photo', id: 'p11', url: 'https://pbs.twimg.com/media/11.jpg' }] },
                  },
                ],
              }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected call: ${url}`);
        },
      }
    );
    assert.equal(mediaHits, 2);
    assert.equal(retryOk.tweets.length, 1);

    // Persistent 403 on recently succeeded account skips extra /2/profile probe & preserves primaryErr over SYND_429
    let profileProbeCalled = false;
    let syndCalled = false;
    await assert.rejects(
      () =>
        fetchTimelineWithFallback(
          {
            accountKey: 'pubacc',
            username: 'pubacc',
            status: 'active',
            lastSuccessAt: new Date().toISOString(),
            consecutiveErrors: 0,
          },
          db,
          env,
          {
            interactive: true,
            baseDelayMs: 0,
            fetchImpl: async (url) => {
              const s = String(url);
              if (s.includes('/media')) return new Response('', { status: 403 });
              if (s.endsWith('/2/profile/pubacc')) {
                profileProbeCalled = true;
                return new Response('{}', { status: 200 });
              }
              if (s.includes('syndication.twitter.com')) {
                syndCalled = true;
                return new Response('Rate limit exceeded', { status: 429 });
              }
              return new Response('err', { status: 500 });
            },
          }
        ),
      (err) => err.errorCode === ErrorCodes.FX_403_TRANSIENT && err.fallbackErrorCode === ErrorCodes.SYND_429
    );
    assert.equal(profileProbeCalled, false, 'Must skip extra /2/profile probe when recently succeeded and consecutiveErrors < 2');
    assert.equal(syndCalled, true);

    // Protected account skips syndication_tl
    let protSyndCalled = false;
    await assert.rejects(
      () =>
        fetchTimelineWithFallback(
          { accountKey: 'protacc', username: 'protacc', status: 'protected', consecutiveErrors: 2 },
          db,
          env,
          {
            interactive: true,
            baseDelayMs: 0,
            fetchImpl: async (url) => {
              const s = String(url);
              if (s.includes('syndication.twitter.com')) {
                protSyndCalled = true;
                return new Response('Rate limit exceeded', { status: 429 });
              }
              return new Response(JSON.stringify({ code: 403, message: 'Protected account' }), { status: 403 });
            },
          }
        ),
      (err) => err.errorCode === ErrorCodes.FX_403_PROTECTED
    );
    assert.equal(protSyndCalled, false, 'Protected account must not fall through to syndication_tl');
  }

  // 3) CB per-run failure cap, default threshold 5, and escalating cooldown (180s -> 300s -> 600s)
  {
    const db = createMemoryD1();
    await initStorage({ STATE_DB: db });

    const r1a = await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, runId: 'run_1' });
    const r1b = await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, runId: 'run_1' });
    const r1c = await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, runId: 'run_1' });
    assert.equal(r1a.failures, 1);
    assert.equal(r1b.failures, 1);
    assert.equal(r1b.cappedForRun, true);
    assert.equal(r1c.failures, 1);
    assert.equal(r1c.state, 'closed');

    for (let i = 2; i <= 5; i++) {
      await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, runId: `run_${i}` });
    }
    const open1 = await getProviderCircuitState(db, 'fxtwitter');
    assert.equal(open1.state, 'open');
    assert.equal(open1.openCount, 1);
    const cd1Sec = (Date.parse(open1.openUntil) - Date.now()) / 1000;
    assert.ok(cd1Sec > 160 && cd1Sec <= 185, `Expected ~180s cooldown, got ${cd1Sec}s`);

    // Simulate half-open expiry -> re-fail escalates to 300s, then 600s
    await db
      .prepare("UPDATE settings SET value = ? WHERE key = 'circuit:fx'")
      .bind(JSON.stringify({ state: 'open', failures: 5, openUntil: new Date(Date.now() - 1000).toISOString(), openCount: 1 }))
      .run();
    const open2 = await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, maxCooldownSeconds: 600, runId: 'run_6' });
    assert.equal(open2.openCount, 2);
    const cd2Sec = (Date.parse(open2.openUntil) - Date.now()) / 1000;
    assert.ok(cd2Sec > 280 && cd2Sec <= 305, `Expected ~300s cooldown, got ${cd2Sec}s`);

    await db
      .prepare("UPDATE settings SET value = ? WHERE key = 'circuit:fx'")
      .bind(JSON.stringify({ state: 'open', failures: 6, openUntil: new Date(Date.now() - 1000).toISOString(), openCount: 2 }))
      .run();
    const open3 = await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180, maxCooldownSeconds: 600, runId: 'run_7' });
    assert.equal(open3.openCount, 3);
    const cd3Sec = (Date.parse(open3.openUntil) - Date.now()) / 1000;
    assert.ok(cd3Sec > 580 && cd3Sec <= 605, `Expected ~600s cooldown, got ${cd3Sec}s`);
  }

  // 4) computeDynamicBackfillBatch scaling & non-fatal lookahead closing empty tail early
  {
    assert.equal(computeDynamicBackfillBatch(40, 1), 10);
    assert.equal(computeDynamicBackfillBatch(40, 3), 4);
    assert.equal(computeDynamicBackfillBatch(10, 1), 3);

    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'TailAcc',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    // Page 1 returns 2 tweets + cursor 'p2'; Page 2 returns [] (empty tail) -> closes immediately as timeline_exhausted
    const job = { jobId: 'bf_tail', username: 'TailAcc', requestedCount: 10, deliveredCount: 0, cursor: null, status: 'running', notifyChatId: '42' };
    const tailRes = await processBackfillJob(job, db, env, {
      maxPerBatch: 8,
      sendDelayMs: 0,
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes('cursor=p2')) {
          return new Response(JSON.stringify({ code: 200, results: [], cursor: {} }), { status: 200 });
        }
        if (s.includes('/media')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [
                { id: '202', created_timestamp: 1766000000, text: 'a', author: { screen_name: 'TailAcc' }, media: { all: [{ type: 'photo', id: 'm202', url: 'https://pbs.twimg.com/media/202.jpg' }] } },
                { id: '201', created_timestamp: 1765000000, text: 'b', author: { screen_name: 'TailAcc' }, media: { all: [{ type: 'photo', id: 'm201', url: 'https://pbs.twimg.com/media/201.jpg' }] } },
              ],
              cursor: { bottom: 'p2' },
            }),
            { status: 200 }
          );
        }
        if (s.includes('api.telegram.org')) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        }
        return new Response('err', { status: 500 });
      },
    });
    assert.equal(tailRes.status, 'done');
    assert.equal(tailRes.completedReason, 'timeline_exhausted');
    assert.equal(tailRes.deliveredCount, 2);

    // Non-fatal lookahead error preserves page 1 progress and nextCursor
    const job2 = { jobId: 'bf_look_err', username: 'TailAcc', requestedCount: 10, deliveredCount: 0, cursor: null, status: 'running', notifyChatId: '42' };
    const nonFatalRes = await processBackfillJob(job2, db, env, {
      maxPerBatch: 8,
      sendDelayMs: 0,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('cursor=p2')) {
          return new Response('boom', { status: 500 });
        }
        if (s.includes('/media')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [
                { id: '301', created_timestamp: 1767000000, text: 'c', author: { screen_name: 'TailAcc' }, media: { all: [{ type: 'photo', id: 'm301', url: 'https://pbs.twimg.com/media/301.jpg' }] } },
              ],
              cursor: { bottom: 'p2' },
            }),
            { status: 200 }
          );
        }
        if (s.includes('api.telegram.org')) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200 });
        }
        return new Response('err', { status: 500 });
      },
    });
    assert.equal(nonFatalRes.status, 'running');
    assert.equal(nonFatalRes.deliveredCount, 1);
    const savedLookErr = await db.prepare("SELECT cursor, delivered_count FROM backfill_jobs WHERE job_id = 'bf_look_err'").first();
    assert.equal(savedLookErr.cursor, 'p2');
    assert.equal(savedLookErr.delivered_count, 1);
  }

  // 5) /backfill UX: runs Batch 1 immediately, edits single message, supersedes old active job, auto-queues on busy lock, status callbacks, cron completion notify & last_error persist, backup/restore
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'UxAcc',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);

    // Seed an older running job to verify supersede
    await createOrUpdateBackfillJob(db, {
      jobId: 'bf_old',
      username: 'UxAcc',
      requestedCount: 20,
      deliveredCount: 1,
      status: 'running',
    });

    const tgLog = [];
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('api.telegram.org')) {
        const method = s.split('/').pop();
        const body = JSON.parse(String(init.body || '{}'));
        tgLog.push({ method, body });
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: tgLog.length, photo: [{ file_id: `f_${tgLog.length}` }] } }),
          { status: 200 }
        );
      }
      if (s.includes('/media')) {
        if (s.includes('cursor=p2')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: Array.from({ length: 2 }, (_, i) => ({
                id: String(100 - i),
                created_timestamp: 1765000000 - i * 86400,
                text: `p2-${i}`,
                author: { screen_name: 'UxAcc' },
                media: { all: [{ type: 'photo', id: `m_${100 - i}`, url: `https://pbs.twimg.com/media/${100 - i}.jpg` }] },
              })),
              cursor: {},
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            code: 200,
            results: Array.from({ length: 8 }, (_, i) => ({
              id: String(200 - i),
              created_timestamp: 1766000000 - i * 86400,
              text: `p1-${i}`,
              author: { screen_name: 'UxAcc' },
              media: { all: [{ type: 'photo', id: `m_${200 - i}`, url: `https://pbs.twimg.com/media/${200 - i}.jpg` }] },
            })),
            cursor: { bottom: 'p2' },
          }),
          { status: 200 }
        );
      }
      return new Response('err', { status: 500 });
    };

    // Verify /backfill @UxAcc 10 runs Batch 1 immediately (account seeded by getPollableAccounts)
    await getPollableAccounts(db, env);
    await handleTelegramUpdate(
      { message: { text: '/backfill @UxAcc 10', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      { fetchImpl: mockFetch, runPollFn: runPoll, pollAccountFn: pollAccount, processBackfillJobFn: processBackfillJob }
    );

    const oldJob = await db.prepare("SELECT status, completed_reason FROM backfill_jobs WHERE job_id = 'bf_old'").first();
    assert.equal(oldJob.status, 'cancelled');
    assert.equal(oldJob.completed_reason, 'superseded');

    const editCalls = tgLog.filter((c) => c.method === 'editMessageText');
    assert.equal(editCalls.length, 1, 'Expected single in-place editMessageText for /backfill Batch 1');
    assert.match(editCalls[0].body.text, /8\/10/);
    assert.equal(editCalls[0].body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('bf:c:'), true);

    // Push account schedule to future so cron only runs backfill, then verify completion notify
    await db.prepare("UPDATE accounts SET next_scheduled_poll_at = '2099-01-01T00:00:00.000Z' WHERE account_key = 'uxacc'").run();
    const cronRes = await runPoll(env, { source: 'cron', sendDelayMs: 0, fetchImpl: mockFetch });
    assert.equal(cronRes.backfillResults[0].status, 'done', JSON.stringify(cronRes));
    const notifyMsg = tgLog.filter((c) => c.method === 'sendMessage' && String(c.body.chat_id) === '42').pop();
    assert.ok(notifyMsg && notifyMsg.body.text.includes('10/10'), 'Cron must notify user on backfill completion');

    // Busy lock auto-queues instead of failing
    await acquirePollLock(db, 'poll', 'held_by_cron', 'cron', 90);
    tgLog.length = 0;
    await handleTelegramUpdate(
      { message: { text: '/backfill @UxAcc 5 force', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      { fetchImpl: mockFetch, runPollFn: runPoll, pollAccountFn: pollAccount, processBackfillJobFn: processBackfillJob }
    );
    await releasePollLock(db, 'poll', 'held_by_cron');
    const queuedEdit = tgLog.find((c) => c.method === 'editMessageText');
    assert.match(queuedEdit.body.text, /queued/i);
    assert.match(queuedEdit.body.text, /FORCE/);

    // recordBackfillJobError persists error and backup/restore preserves new columns
    const activeJob = await db.prepare("SELECT job_id FROM backfill_jobs WHERE status = 'running' LIMIT 1").first();
    await recordBackfillJobError(db, activeJob.job_id, 'Upstream 503 test');
    const withErr = await db.prepare('SELECT last_error, force_resend, notify_chat_id FROM backfill_jobs WHERE job_id = ?').bind(activeJob.job_id).first();
    assert.equal(withErr.last_error, 'Upstream 503 test');
    assert.equal(withErr.force_resend, 1);
    assert.equal(withErr.notify_chat_id, '42');

    // Callback bf:c cancels and bf:r resumes
    const cancelCb = await handleTelegramUpdate(
      { callback_query: { id: 'cb_bf_c', from: { id: 42 }, data: `bf:c:${activeJob.job_id}`, message: { message_id: 50, chat: { id: 42 } } } },
      env,
      { fetchImpl: mockFetch }
    );
    assert.equal(cancelCb.status, 'cancelled');
    const resumeCb = await handleTelegramUpdate(
      { callback_query: { id: 'cb_bf_r', from: { id: 42 }, data: `bf:r:${activeJob.job_id}`, message: { message_id: 50, chat: { id: 42 } } } },
      env,
      { fetchImpl: mockFetch }
    );
    assert.equal(resumeCb.status, 'running');

    // Backup/restore preserves 4 new columns on backfill_jobs
    const backup = await exportBackup(db, env);
    const dbCopy = createMemoryD1();
    await initStorage({ STATE_DB: dbCopy });
    await restoreBackup(dbCopy, backup);
    const restoredJob = await dbCopy.prepare('SELECT notify_chat_id, force_resend, skipped_count, completed_reason FROM backfill_jobs WHERE job_id = ?').bind(activeJob.job_id).first();
    assert.equal(restoredJob.notify_chat_id, '42');
    assert.equal(restoredJob.force_resend, 1);
  }
});

test('v1.1.4 /add false-404 fix, input sanitization, bot/webhook error logging, GET /probe, and /backfill resume cancelled', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    TRIGGER_KEY: 'probe-secret',
  };
  await initStorage(env);

  // 1) lookupProfileDetailed: /media 404 + v1 timeout/429/500 -> status 'error' (NOT 'not_found')
  const makeTransientFetch = (v1Mode) => async (url) => {
    const s = String(url);
    if (s.includes('/2/profile/SlowUser/media')) {
      return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
    }
    if (s.endsWith('/SlowUser')) {
      if (v1Mode === 'timeout') {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        err.isTimeout = true;
        throw err;
      }
      if (v1Mode === '429') return new Response('Too Many Requests', { status: 429 });
      if (v1Mode === '500') return new Response('Internal Server Error', { status: 500 });
    }
    if (s.includes('/2/profile/GhostUser/media') || s.endsWith('/GhostUser')) {
      return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
    }
    if (s.includes('/2/profile/Qw1ko_qvq/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            {
              id: '9001',
              text: 'hi',
              author: { id: '1606597395894222848', screen_name: 'Qw1ko_qvq' },
              media: { all: [{ type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/p1.jpg' }] },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  for (const mode of ['timeout', '429', '500']) {
    const res = await lookupProfileDetailed('SlowUser', {
      fetchImpl: makeTransientFetch(mode),
      maxAttempts: 1,
      timeoutMs: 1000,
      baseDelayMs: 0,
    });
    assert.equal(res.status, 'error', `Expected error for v1 ${mode}, got ${res.status}`);
    assert.notEqual(res.errorCode, 'FX_404_NOT_FOUND');
  }

  // /add SlowUser with v1 timeout adds as unverified instead of rejecting, and logs to error_logs (component='bot')
  const tgCalls = [];
  const addFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('api.telegram.org/bot')) {
      tgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
    }
    return makeTransientFetch('timeout')(url, init);
  };
  await handleTelegramUpdate(
    { message: { text: '/add SlowUser', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: addFetch }
  );
  assert.ok((await getEffectiveAccounts(db, env)).includes('SlowUser'));
  const slowErr = await db
    .prepare("SELECT component, account_key, error_code FROM error_logs WHERE account_key = 'slowuser' ORDER BY id DESC LIMIT 1")
    .first();
  assert.equal(slowErr?.component, 'bot');
  assert.equal(slowErr?.error_code, 'FX_TIMEOUT');

  // 2) /add rejects confirmed dual-404 (GhostUser) AND writes component='bot' to error_logs
  await handleTelegramUpdate(
    { message: { text: '/add GhostUser', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: addFetch }
  );
  assert.ok(!(await getEffectiveAccounts(db, env)).includes('GhostUser'));
  const ghostErr = await db
    .prepare("SELECT component, account_key, error_code FROM error_logs WHERE account_key = 'ghostuser' ORDER BY id DESC LIMIT 1")
    .first();
  assert.equal(ghostErr?.component, 'bot');
  assert.equal(ghostErr?.error_code, 'FX_404_NOT_FOUND');

  // 3) /add sanitizes zero-width chars, bare x.com/, mobile.x.com/, and fxtwitter.com/
  for (const variant of [
    '\u200BQw1ko_qvq\uFEFF',
    'x.com/Qw1ko_qvq',
    'https://mobile.x.com/Qw1ko_qvq?s=20',
    'fxtwitter.com/Qw1ko_qvq',
  ]) {
    await db.prepare('DELETE FROM accounts WHERE account_key = ?').bind('qw1ko_qvq').run();
    await handleTelegramUpdate(
      { message: { text: `/add ${variant}`, from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      { fetchImpl: addFetch }
    );
    const added = await db.prepare('SELECT username, x_user_id FROM accounts WHERE account_key = ?').bind('qw1ko_qvq').first();
    assert.equal(added?.username, 'Qw1ko_qvq', `Failed to sanitize input: ${JSON.stringify(variant)}`);
    assert.equal(added?.x_user_id, '1606597395894222848');
  }

  // 4) GET /probe?user=Qw1ko_qvq enforces X-Trigger-Key and returns lookup result
  const origFetch = globalThis.fetch;
  const webhookTgCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('api.telegram.org/bot')) {
      webhookTgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 202 } }), { status: 200 });
    }
    return makeTransientFetch('timeout')(url, init);
  };
  try {
    const unauth = await worker.fetch(new Request('https://example.workers.dev/probe?user=Qw1ko_qvq'), env, null);
    assert.equal(unauth.status, 401);

    const badUser = await worker.fetch(
      new Request('https://example.workers.dev/probe?user=bad-user-name!', {
        headers: { 'X-Trigger-Key': env.TRIGGER_KEY },
      }),
      env,
      null
    );
    assert.equal(badUser.status, 400);

    const probeRes = await worker.fetch(
      new Request('https://example.workers.dev/probe?user=Qw1ko_qvq', {
        headers: { 'X-Trigger-Key': env.TRIGGER_KEY },
      }),
      env,
      null
    );
    assert.equal(probeRes.status, 200);
    const probeJson = await probeRes.json();
    assert.equal(probeJson.ok, true);
    assert.equal(probeJson.username, 'Qw1ko_qvq');
    assert.equal(probeJson.lookup.status, 'ok');
    assert.equal(probeJson.lookup.user.id, '1606597395894222848');

    // 5) POST /webhook persists uncaught handler error into D1 error_logs (component='bot') and replies to admin
    let failOnce = true;
    const crashingDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql) => {
            if (failOnce && String(sql).includes('SELECT account_key, username, status, sent_count')) {
              failOnce = false;
              throw new Error('Simulated webhook crash');
            }
            return target.prepare(sql);
          };
        }
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const secret = await deriveWebhookSecret(env);
    const whRes = await worker.fetch(
      new Request('https://example.workers.dev/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': secret,
        },
        body: JSON.stringify({
          message: { text: '/list', from: { id: 42 }, chat: { id: 42, type: 'private' } },
        }),
      }),
      { ...env, STATE_DB: crashingDb },
      null
    );
    assert.equal(whRes.status, 200);
    const whErr = await db
      .prepare("SELECT component, error_code, reason FROM error_logs WHERE error_code = 'WEBHOOK_ERROR' ORDER BY id DESC LIMIT 1")
      .first();
    assert.equal(whErr?.component, 'bot');
    assert.match(whErr?.reason || '', /Simulated webhook crash/);
    assert.ok(webhookTgCalls.some((c) => c.method === 'sendMessage' && /Command error/i.test(c.body.text)));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 6) /backfill resume @user resumes a cancelled backfill job
  await db
    .prepare(
      `INSERT INTO backfill_jobs (job_id, account_key, username, requested_count, delivered_count, status, created_at, updated_at)
       VALUES ('bf_cancel_test', 'qw1ko_qvq', 'Qw1ko_qvq', 5, 1, 'cancelled', ?, ?)`
    )
    .bind(new Date().toISOString(), new Date().toISOString())
    .run();
  await handleTelegramUpdate(
    { message: { text: '/backfill resume @Qw1ko_qvq', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl: addFetch }
  );
  const resumedJob = await db
    .prepare('SELECT status FROM backfill_jobs WHERE job_id = ?')
    .bind('bf_cancel_test')
    .first();
  assert.equal(resumedJob?.status, 'running');
});

test('v1.1.5 bookmark & baseline regressions: /backfill seeds last_tweet_id, first-poll failure baselines cleanly, pinned tweet max-ID & monotonic guard', async () => {
  const makeMediaTweetLocal = (id, { pinned = false, user = 'Qw1ko_qvq', uid = '1606597395894222848' } = {}) => ({
    id: String(id),
    text: `Post ${id}`,
    url: `https://x.com/${user}/status/${id}`,
    created_timestamp: 1735000000 + Number(id),
    author: { screen_name: user, name: user, id: uid },
    ...(pinned ? { pinned: true } : {}),
    media: {
      all: [
        {
          id: `m${id}`,
          type: 'photo',
          url: `https://pbs.twimg.com/media/img_${id}.jpg`,
        },
      ],
    },
  });

  // 1) Exact @Qw1ko_qvq scenario: /add -> /backfill 5 -> cron poll must send 0 extra tweets;
  //    then genuinely new tweet 112 arrives -> cron sends only 112;
  //    then another /backfill 5 still delivers older undelivered tweets 106..102 while keeping last_tweet_id = 112.
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TELEGRAM_BOT_TOKEN: '123:ABC',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      MAX_TWEETS_PER_RUN: '5',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'Qw1ko_qvq', { xUserId: '1606597395894222848' });

    const timeline = Array.from({ length: 11 }, (_, idx) => makeMediaTweetLocal(111 - idx));
    const sentIds = [];
    const mockFetch = async (url, init) => {
      const s = String(url);
      if (s.includes('/2/profile/Qw1ko_qvq/media')) {
        return new Response(JSON.stringify({ code: 200, results: timeline }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const m = /status\/(\d+)/.exec(String(body.caption || ''));
        if (m) sentIds.push(m[1]);
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentIds.length } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const bf1 = await processBackfillJob(
      {
        job_id: 'bf_q1',
        account_key: 'qw1ko_qvq',
        username: 'Qw1ko_qvq',
        requested_count: 5,
        delivered_count: 0,
        cursor: null,
        status: 'running',
      },
      db,
      env,
      { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 5 }
    );
    assert.equal(bf1.status, 'done');
    assert.equal(bf1.deliveredCount, 5);
    assert.deepEqual(sentIds, ['111', '110', '109', '108', '107']);

    const accAfterBf1 = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'qw1ko_qvq'").first();
    assert.equal(accAfterBf1.last_tweet_id, '111');

    // Follow-up cron poll with no new tweets must send 0 posts (NOT 5 extra!)
    const poll1 = await pollAccount('Qw1ko_qvq', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(poll1.baseline, false);
    assert.equal(poll1.deliveredTweets, 0);
    assert.equal(sentIds.length, 5);

    // Genuinely new tweet 112 arrives -> cron delivers ONLY 112 and advances bookmark to 112
    timeline.unshift(makeMediaTweetLocal(112));
    const poll2 = await pollAccount('Qw1ko_qvq', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(poll2.deliveredTweets, 1);
    assert.deepEqual(sentIds.slice(5), ['112']);
    const accAfterPoll2 = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'qw1ko_qvq'").first();
    assert.equal(accAfterPoll2.last_tweet_id, '112');

    // Subsequent backfill 5 still delivers older undelivered tweets 106..102 and preserves last_tweet_id = 112
    const bf2 = await processBackfillJob(
      {
        job_id: 'bf_q2',
        account_key: 'qw1ko_qvq',
        username: 'Qw1ko_qvq',
        requested_count: 5,
        delivered_count: 0,
        cursor: null,
        status: 'running',
      },
      db,
      env,
      { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 5 }
    );
    assert.equal(bf2.status, 'done');
    assert.equal(bf2.deliveredCount, 5);
    assert.deepEqual(sentIds.slice(6), ['106', '105', '104', '103', '102']);
    const accAfterBf2 = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'qw1ko_qvq'").first();
    assert.equal(accAfterBf2.last_tweet_id, '112');
  }

  // 2) Multi-batch backfill on a brand-new account: batch 1 immediately seeds last_tweet_id,
  //    intervening cron poll sends 0, batch 2 completes remaining items cleanly.
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TELEGRAM_BOT_TOKEN: '123:ABC',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      MAX_TWEETS_PER_RUN: '5',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'MultiBatchUser');

    const timeline = Array.from({ length: 10 }, (_, idx) => makeMediaTweetLocal(210 - idx, { user: 'MultiBatchUser', uid: '202' }));
    const sentIds = [];
    const mockFetch = async (url, init) => {
      const s = String(url);
      if (s.includes('/2/profile/MultiBatchUser/media')) {
        return new Response(JSON.stringify({ code: 200, results: timeline }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const m = /status\/(\d+)/.exec(String(body.caption || ''));
        if (m) sentIds.push(m[1]);
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentIds.length } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const batch1 = await processBackfillJob(
      {
        job_id: 'bf_mb1',
        account_key: 'multibatchuser',
        username: 'MultiBatchUser',
        requested_count: 7,
        delivered_count: 0,
        cursor: null,
        status: 'running',
      },
      db,
      env,
      { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 4 }
    );
    assert.equal(batch1.status, 'running');
    assert.equal(batch1.deliveredCount, 4);
    const accMid = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'multibatchuser'").first();
    assert.equal(accMid.last_tweet_id, '210');

    const midPoll = await pollAccount('MultiBatchUser', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(midPoll.deliveredTweets, 0);

    const jobRow = await db.prepare("SELECT * FROM backfill_jobs WHERE job_id = 'bf_mb1'").first();
    const batch2 = await processBackfillJob(jobRow, db, env, { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 4 });
    assert.equal(batch2.status, 'done');
    assert.equal(batch2.deliveredCount, 7);
    assert.deepEqual(sentIds, ['210', '209', '208', '207', '206', '205', '204']);
  }

  // 3) First-poll failure (recordAccountFailure sets last_checked_at while last_tweet_id is NULL)
  //    must still baseline cleanly on recovery without dumping historical posts.
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TELEGRAM_BOT_TOKEN: '123:ABC',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      MAX_TWEETS_PER_RUN: '5',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'FlakyFirst');
    await recordAccountFailure(db, 'FlakyFirst', { errorCode: 'FX_5XX', errorMessage: 'temporary outage' });

    const preRow = await db.prepare("SELECT last_checked_at, last_tweet_id FROM accounts WHERE account_key = 'flakyfirst'").first();
    assert.ok(preRow.last_checked_at);
    assert.equal(preRow.last_tweet_id, null);

    let tgCalls = 0;
    const timeline = Array.from({ length: 6 }, (_, idx) => makeMediaTweetLocal(306 - idx, { user: 'FlakyFirst', uid: '303' }));
    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes('/2/profile/FlakyFirst/media')) {
        return new Response(JSON.stringify({ code: 200, results: timeline }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) {
        tgCalls++;
        return new Response(JSON.stringify({ ok: true, result: { message_id: tgCalls } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const recPoll = await pollAccount('FlakyFirst', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(recPoll.baseline, true);
    assert.equal(recPoll.deliveredTweets, 0);
    assert.equal(tgCalls, 0);
    const postRow = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'flakyfirst'").first();
    assert.equal(postRow.last_tweet_id, '306');
  }

  // 4) Pinned older tweet at index 0 must NOT poison last_tweet_id on either pollAccount baseline or processBackfillJob
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TELEGRAM_BOT_TOKEN: '123:ABC',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      FXTWITTER_BASE_URL: 'https://fx.test',
      ENABLE_SYNDICATION_FALLBACK: 'false',
      ENABLE_VXTWITTER_FALLBACK: 'false',
      SEND_DELAY_MS: '0',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'PinnedPoll');
    await addTargetAccount(db, env, 'PinnedBf');

    const makePinnedTimeline = (user, uid) => [
      makeMediaTweetLocal(100, { pinned: true, user, uid }),
      makeMediaTweetLocal(505, { user, uid }),
      makeMediaTweetLocal(504, { user, uid }),
      makeMediaTweetLocal(503, { user, uid }),
    ];

    const sentBf = [];
    const mockFetch = async (url, init) => {
      const s = String(url);
      if (s.includes('/2/profile/PinnedPoll/media')) {
        return new Response(JSON.stringify({ code: 200, results: makePinnedTimeline('PinnedPoll', '404') }), { status: 200 });
      }
      if (s.includes('/2/profile/PinnedBf/media')) {
        return new Response(JSON.stringify({ code: 200, results: makePinnedTimeline('PinnedBf', '505') }), { status: 200 });
      }
      if (s.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body || '{}'));
        const m = /status\/(\d+)/.exec(String(body.caption || ''));
        if (m) sentBf.push(m[1]);
        return new Response(JSON.stringify({ ok: true, result: { message_id: sentBf.length } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    };

    const pBase = await pollAccount('PinnedPoll', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(pBase.baseline, true);
    const pRow = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'pinnedpoll'").first();
    assert.equal(pRow.last_tweet_id, '505');

    const bfPin = await processBackfillJob(
      {
        job_id: 'bf_pin',
        account_key: 'pinnedbf',
        username: 'PinnedBf',
        requested_count: 2,
        delivered_count: 0,
        cursor: null,
        status: 'running',
      },
      db,
      env,
      { fetchImpl: mockFetch, sendDelayMs: 0, maxPerBatch: 2 }
    );
    assert.equal(bfPin.deliveredCount, 2);
    const bfRow = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'pinnedbf'").first();
    assert.equal(bfRow.last_tweet_id, '505');

    const sentBefore = sentBf.length;
    const followPoll = await pollAccount('PinnedBf', db, env, { fetchImpl: mockFetch, sendDelayMs: 0 });
    assert.equal(followPoll.deliveredTweets, 0);
    assert.equal(sentBf.length, sentBefore);
  }

  // 5) Monotonic recordAccountSuccess guard: older lastTweetId must never roll bookmark backwards
  {
    const db = createMemoryD1();
    const env = { STATE_DB: db, TELEGRAM_CHAT_ID: '-100111' };
    await initStorage(env);
    await recordAccountSuccess(db, 'MonoUser', { lastTweetId: '505' });
    await recordAccountSuccess(db, 'MonoUser', { lastTweetId: '400' });
    const row = await db.prepare("SELECT last_tweet_id FROM accounts WHERE account_key = 'monouser'").first();
    assert.equal(row.last_tweet_id, '505');
  }
});

test('v1.1.6 lookupProfileDetailed & /add: /about cross-verification recovers from FxTwitter false-404s, guards suspended accounts, and fails over across mirrors', async () => {
  // 1) /media 404 + v1 404 ("User not found") + /2/profile/{user}/about 200 with about_account -> status 'ok' (verifiedVia 'about')
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'NASA',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
    };
    await initStorage(env);

    const tgCalls = [];
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/5t5XUE/media')) {
        return new Response(JSON.stringify({ code: 404, results: [], cursor: { top: null, bottom: null } }), { status: 404 });
      }
      if (s.endsWith('/5t5XUE')) {
        return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
      }
      if (s.includes('/2/profile/5t5XUE/about')) {
        return new Response(
          JSON.stringify({
            code: 200,
            message: 'OK',
            about_account: { based_in: 'Hong Kong', created_country_accurate: true },
          }),
          { status: 200 }
        );
      }
      if (s.includes('api.telegram.org/bot')) {
        tgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 301 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const lookup = await lookupProfileDetailed('5t5XUE', {
      fetchImpl: mockFetch,
      maxAttempts: 1,
      baseDelayMs: 0,
      timeoutMs: 1000,
    });
    assert.equal(lookup.status, 'ok');
    assert.equal(lookup.verifiedVia, 'about');
    assert.equal(lookup.user.screen_name, '5t5XUE');

    await handleTelegramUpdate(
      { message: { text: '/add 5t5XUE', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      { fetchImpl: mockFetch }
    );
    assert.ok((await getEffectiveAccounts(db, env)).includes('5t5XUE'));
    const reply = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(reply.body.text.includes('Added') && reply.body.text.includes('@5t5XUE'));
  }

  // 2) /media 404 + v1 404 + /about 200 WITHOUT about_account (suspended-account shape) must NOT falsely verify as 'ok'
  {
    const res = await lookupProfileDetailed('SuspendedNoMeta', {
      maxAttempts: 1,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/about')) {
          return new Response(JSON.stringify({ code: 200, message: 'OK' }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
      },
    });
    assert.equal(res.status, 'not_found');
    assert.equal(res.errorCode, 'FX_404_NOT_FOUND');
  }

  // 3) /media 404 + v1 404 + /about 500/timeout -> status 'error' (NOT false FX_404_NOT_FOUND)
  {
    const res = await lookupProfileDetailed('FlakyAboutUser', {
      maxAttempts: 1,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/about')) {
          return new Response('Internal Server Error', { status: 500 });
        }
        return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
      },
    });
    assert.equal(res.status, 'error');
    assert.equal(res.errorCode, 'FX_5XX');
  }

  // 4) Primary upstream returns 404 on /media, v1, and /about -> fails over to mirror upstream and succeeds
  {
    const res = await lookupProfileDetailed('MirrorUser', {
      baseUrls: ['https://primary.fx.test', 'https://mirror.fx.test'],
      maxAttempts: 1,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('primary.fx.test')) {
          return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
        }
        if (s.includes('mirror.fx.test/2/profile/MirrorUser/media')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [{ id: '1', author: { id: '777', screen_name: 'MirrorUser' } }],
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(res.status, 'ok');
    assert.equal(res.user.id, '777');
  }

  // 5) 404 JSON with reason="suspended" classifies as FX_403_SUSPENDED even without "suspend" in message
  {
    const res = await lookupProfileDetailed('BannedReasonUser', {
      maxAttempts: 1,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/2/profile/BannedReasonUser/media')) {
          return new Response(JSON.stringify({ code: 404, results: [] }), { status: 404 });
        }
        if (s.endsWith('/BannedReasonUser')) {
          return new Response(JSON.stringify({ code: 404, message: 'Account unavailable', reason: 'suspended' }), { status: 404 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(res.status, 'suspended');
    assert.equal(res.errorCode, 'FX_403_SUSPENDED');
  }
});

test('v1.1.7 resilience, retry UX & local timezone: id-first fetch, /about FX_404_TRANSIENT, backfill/check inline retries, cron backoff & /tz', async () => {
  // 1) Primary id:{xUserId} fetch succeeds without hitting handle; fast-fallback to handle on 404/400 (single attempt on id)
  {
    const calls = [];
    const okRes = await fetchUserMediaWithCursor('5t5XUE', {
      xUserId: '2107793612205604864',
      maxAttempts: 2,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        calls.push(s);
        if (s.includes('/2/profile/id%3A2107793612205604864/media')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [{ id: '900', text: 'hi', author: { id: '2107793612205604864', screen_name: '5t5XUE' }, media: { all: [{ type: 'photo', id: 'p900', url: 'https://pbs.twimg.com/media/900.jpg' }] } }],
            }),
            { status: 200 }
          );
        }
        return new Response('unexpected handle call', { status: 500 });
      },
    });
    assert.equal(okRes.tweets.length, 1);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('id%3A2107793612205604864'));

    const fallbackCalls = [];
    const fbRes = await fetchUserMediaWithCursor('MirrorUser', {
      xUserId: '999111',
      maxAttempts: 2,
      baseDelayMs: 0,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        const s = String(url);
        fallbackCalls.push(s);
        if (s.includes('id%3A999111')) {
          return new Response(JSON.stringify({ code: 404, message: 'not supported' }), { status: 404 });
        }
        if (s.includes('/2/profile/MirrorUser/media')) {
          return new Response(
            JSON.stringify({
              code: 200,
              results: [{ id: '901', text: 'ok', author: { id: '999111', screen_name: 'MirrorUser' }, media: { all: [{ type: 'photo', id: 'p901', url: 'https://pbs.twimg.com/media/901.jpg' }] } }],
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(fbRes.tweets.length, 1);
    assert.equal(fallbackCalls.filter((u) => u.includes('id%3A999111')).length, 1);
  }

  // 2) Timeline /media 404 + /about 200 (with about_account) -> FX_404_TRANSIENT, failover-eligible, does NOT increment consecutive_404 or open global CB
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'Flaky5t5',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      BOT_LANGUAGE: 'vi',
      ENABLE_SYNDICATION_FALLBACK: 'false',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'Flaky5t5', {});
    await db.prepare("UPDATE settings SET value = 'true' WHERE key = 'accounts_seeded'").run();

    const tgCalls = [];
    const mockFetch = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('/2/profile/Flaky5t5/about')) {
        return new Response(JSON.stringify({ code: 200, message: 'OK', about_account: { based_in: 'Hong Kong' } }), { status: 200 });
      }
      if (s.includes('/2/profile/Flaky5t5/media')) {
        return new Response(JSON.stringify({ code: 404, results: [] }), { status: 404 });
      }
      if (s.includes('/2/profile/Flaky5t5')) {
        return new Response(JSON.stringify({ code: 404, message: 'User not found' }), { status: 404 });
      }
      if (s.includes('api.telegram.org/bot')) {
        tgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 401 } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    let caught = null;
    try {
      await fetchTimelineWithFallback('Flaky5t5', db, env, {
        fetchImpl: mockFetch,
        baseDelayMs: 0,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught);
    assert.equal(caught.errorCode, ErrorCodes.FX_404_TRANSIENT);
    assert.equal(caught.verifiedViaAbout, true);
    const cb = await getProviderCircuitState(db, 'fxtwitter');
    assert.equal(cb.failures, 0);

    await runPoll(env, { fetchImpl: mockFetch, sendDelayMs: 0, ignoreSchedule: true });
    const accRow = await db.prepare("SELECT consecutive_404, consecutive_errors, last_error_code FROM accounts WHERE account_key = 'flaky5t5'").first();
    assert.equal(Number(accRow.consecutive_404), 0);
    assert.equal(Number(accRow.consecutive_errors), 1);
    assert.equal(accRow.last_error_code, ErrorCodes.FX_404_TRANSIENT);
  }

  // 3) getJsonWithRetry HTTP 200 {code:404, reason:'suspended'} with retryOn404=true keeps FX_403_SUSPENDED & stops immediately
  {
    let calls = 0;
    let err = null;
    try {
      await fetchUserMediaWithCursor('SuspJsonUser', {
        maxAttempts: 3,
        baseDelayMs: 0,
        timeoutMs: 1000,
        fetchImpl: async () => {
          calls++;
          return new Response(JSON.stringify({ code: 404, message: 'Unavailable', reason: 'suspended' }), { status: 200 });
        },
      });
    } catch (e) {
      err = e;
    }
    assert.ok(err);
    assert.equal(err.errorCode, ErrorCodes.FX_403_SUSPENDED);
    assert.equal(err.confirmedAccountBlock, true);
    assert.equal(calls, 1);
  }

  // 4) /check @user singleAccountInteractive retries once inline on transient 404/500
  {
    let attempts = 0;
    const res = await fetchTimelineWithFallback('RetryCheckUser', null, { ENABLE_SYNDICATION_FALLBACK: 'false' }, {
      interactive: true,
      singleAccountInteractive: true,
      baseDelayMs: 0,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/2/profile/RetryCheckUser/media')) {
          attempts++;
          if (attempts === 1) return new Response('boom', { status: 500 });
          return new Response(
            JSON.stringify({
              code: 200,
              results: [{ id: '20', text: 'ok', author: { id: '20', screen_name: 'RetryCheckUser' }, media: { all: [{ type: 'photo', id: 'p20', url: 'https://pbs.twimg.com/media/20.jpg' }] } }],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ code: 404, message: 'not found' }), { status: 404 });
      },
    });
    assert.equal(res.tweets.length, 1);
    assert.equal(attempts, 2);
  }

  // 5) /backfill transient error keeps status='running', local ETA & Retry button; bf:rt: clears last_error & runs immediately; /backfill resume only revives latest job
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: '5t5XUE',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      BOT_LANGUAGE: 'vi',
    };
    await initStorage(env);
    await addTargetAccount(db, env, '5t5XUE', {});

    const tgCalls = [];
    const mockTg = async (url, init = {}) => {
      const s = String(url);
      if (s.includes('api.telegram.org/bot')) {
        const method = s.split('/').pop();
        tgCalls.push({ method, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    };

    // Historical cancelled job
    await createOrUpdateBackfillJob(db, {
      jobId: 'bf_old_cancelled',
      username: '5t5XUE',
      requestedCount: 5,
      deliveredCount: 0,
      status: 'cancelled',
      lastError: 'old error',
    });

    await handleTelegramUpdate(
      { message: { text: '/backfill 5t5XUE 3', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
      env,
      {
        fetchImpl: mockTg,
        processBackfillJobFn: async () => {
          const e = new Error('HTTP 404 on https://api.fxtwitter.com/2/profile/5t5XUE/media');
          e.errorCode = ErrorCodes.FX_404_TRANSIENT;
          e.verifiedViaAbout = true;
          throw e;
        },
      }
    );

    const activeJobs = await db.prepare("SELECT * FROM backfill_jobs WHERE account_key = '5t5xue' AND status = 'running'").all();
    assert.equal(activeJobs.results.length, 1);
    const jobId = activeJobs.results[0].job_id;
    assert.ok(activeJobs.results[0].last_error);

    const lastMsg = tgCalls.filter((c) => c.method === 'editMessageText').at(-1);
    assert.ok(lastMsg.body.text.includes('Tạm lỗi'));
    assert.ok(lastMsg.body.text.includes('GMT+7'));
    const flatButtons = lastMsg.body.reply_markup.inline_keyboard.flat();
    for (const btn of flatButtons) {
      assert.ok(Buffer.byteLength(btn.callback_data, 'utf8') <= 64);
    }
    assert.ok(flatButtons.some((b) => b.callback_data === `bf:rt:${jobId}`));

    // updateBackfillJobStatus clearError clears last_error to NULL
    await updateBackfillJobStatus(db, jobId, 'paused', { clearError: true });
    const cleared = await getBackfillJobById(db, jobId);
    assert.equal(cleared.last_error, null);

    // Clicking bf:rt:<jobId> clears error & runs Batch 1 immediately
    let retried = false;
    await handleTelegramUpdate(
      {
        callback_query: {
          id: 'cb_rt_1',
          from: { id: 42 },
          data: `bf:rt:${jobId}`,
          message: { message_id: 501, chat: { id: 42, type: 'private' } },
        },
      },
      env,
      {
        fetchImpl: mockTg,
        processBackfillJobFn: async (job) => {
          retried = true;
          await updateBackfillJobStatus(db, job.job_id, 'done', { clearError: true });
          return { jobId: job.job_id, username: '5t5XUE', fetched: 3, deliveredTweets: 3, deliveredCount: 3, requestedCount: 3, status: 'done', completedReason: 'requested_met' };
        },
      }
    );
    assert.equal(retried, true);
    const oldCancelled = await getBackfillJobById(db, 'bf_old_cancelled');
    assert.equal(oldCancelled.status, 'cancelled');

    // getLatestResumableBackfillJob prefers paused > running > cancelled and never revives old cancelled job
    await createOrUpdateBackfillJob(db, { jobId: 'bf_paused_new', username: '5t5XUE', requestedCount: 2, deliveredCount: 0, status: 'paused', lastError: 'temp' });
    const latest = await getLatestResumableBackfillJob(db, '5t5XUE');
    assert.equal(latest.job_id, 'bf_paused_new');
  }

  // 6) Cron backfill backoff, hasPendingCronWork idle guard, non-starvation of job 2 & permanent auto-pause
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'AccA,AccB',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
    };
    await initStorage(env);
    await db.prepare("UPDATE settings SET value = 'true' WHERE key = 'accounts_seeded'").run();
    const futureSched = new Date(Date.now() + 3600_000).toISOString();
    await addTargetAccount(db, env, 'AccA', {});
    await addTargetAccount(db, env, 'AccB', {});
    await db.prepare('UPDATE accounts SET next_scheduled_poll_at = ?').bind(futureSched).run();

    await createOrUpdateBackfillJob(db, { jobId: 'bf_job1', username: 'AccA', requestedCount: 2, deliveredCount: 0, status: 'running', notifyChatId: '42' });
    const bo = await recordBackfillRetryBackoff(db, 'bf_job1');
    assert.equal(bo.count, 1);
    assert.equal(bo.exhausted, false);

    // Job 1 backed off -> cron stays idle (Zero-Write Idle Fast Path)
    const idleCheck = await hasPendingCronWork(db);
    assert.equal(idleCheck.idle, true);

    // Add job 2 (due now) -> cron wakes up and runs job 2 (no starvation!)
    await createOrUpdateBackfillJob(db, { jobId: 'bf_job2', username: 'AccB', requestedCount: 1, deliveredCount: 0, status: 'running', notifyChatId: '42' });
    const awakeCheck = await hasPendingCronWork(db);
    assert.equal(awakeCheck.idle, false);
    assert.equal(awakeCheck.activeBackfill, true);

    const tgCalls = [];
    await runPoll(env, {
      sendDelayMs: 0,
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        if (s.includes('/2/profile/AccB/media')) {
          return new Response(
            JSON.stringify({ code: 200, results: [{ id: '1', text: 'b', author: { id: '2', screen_name: 'AccB' }, media: { all: [{ type: 'photo', id: 'pb1', url: 'https://pbs.twimg.com/media/b1.jpg' }] } }] }),
            { status: 200 }
          );
        }
        if (s.includes('api.telegram.org/bot')) {
          tgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 601 } }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal((await getBackfillJobById(db, 'bf_job2')).status, 'done');
    assert.equal((await getBackfillJobById(db, 'bf_job1')).status, 'running');

    // Clear backoff on job 1, simulate permanent protected error -> auto-paused + notified with Retry/Cancel buttons
    await clearBackfillRetryMeta(db, 'bf_job1');
    await runPoll(env, {
      sendDelayMs: 0,
      fetchImpl: async (url, init = {}) => {
        const s = String(url);
        if (s.includes('/2/profile/AccA/media')) {
          return new Response(JSON.stringify({ code: 403, message: 'Account is protected' }), { status: 403 });
        }
        if (s.includes('api.telegram.org/bot')) {
          tgCalls.push({ method: s.split('/').pop(), body: JSON.parse(init.body) });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 602 } }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal((await getBackfillJobById(db, 'bf_job1')).status, 'paused');
    assert.equal(await getBackfillRetryMeta(db, 'bf_job1'), null);
    const pauseNotice = tgCalls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(pauseNotice.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'bf:rt:bf_job1'));
  }

  // 7) /check retry buttons: ck:rt:_failed excludes protected/suspended/paused; pv:rs:ck: & pv:rs:bf: route BEFORE pv:rs:<provider>
  {
    const db = createMemoryD1();
    const env = {
      STATE_DB: db,
      TARGET_ACCOUNTS: 'OkAcc,ErrAcc,PrivAcc',
      TELEGRAM_BOT_TOKEN: '123:TEST',
      TELEGRAM_CHAT_ID: '-100111',
      ADMIN_USER_ID: '42',
      BOT_LANGUAGE: 'vi',
    };
    await initStorage(env);
    await addTargetAccount(db, env, 'OkAcc', {});
    await addTargetAccount(db, env, 'ErrAcc', {});
    await addTargetAccount(db, env, 'PrivAcc', {});
    await db.prepare("UPDATE accounts SET status = 'error', last_error_code = 'FX_5XX', consecutive_errors = 3 WHERE account_key = 'erracc'").run();
    await db.prepare("UPDATE accounts SET status = 'protected', last_error_code = 'FX_403_PROTECTED', consecutive_errors = 5 WHERE account_key = 'privacc'").run();

    const failedList = await listFailedMonitoredAccounts(db);
    assert.deepEqual(failedList.map((a) => a.accountKey), ['erracc']);

    const tgCalls = [];
    const mockTg = async (url, init = {}) => {
      if (String(url).includes('api.telegram.org/bot')) {
        tgCalls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 701 } }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    };

    // Open circuit breaker, then click pv:rs:ck:erracc -> MUST reset CB & run check (NOT reject as invalid provider 'ck'!)
    for (let i = 0; i < 6; i++) {
      await recordProviderCircuitFailure(db, 'fxtwitter', { threshold: 5, cooldownSeconds: 180 });
    }
    assert.equal((await getProviderCircuitState(db, 'fxtwitter')).state, 'open');

    let checkedUser = null;
    const cbRes = await handleTelegramUpdate(
      {
        callback_query: {
          id: 'cb_pv_ck',
          from: { id: 42 },
          data: 'pv:rs:ck:erracc',
          message: { message_id: 701, chat: { id: 42, type: 'private' } },
        },
      },
      env,
      {
        fetchImpl: mockTg,
        pollAccountFn: async (acc) => {
          checkedUser = typeof acc === 'string' ? acc : acc.username;
          return { username: checkedUser, fetched: 1, deliveredTweets: 0, failedTweets: 0 };
        },
      }
    );
    assert.equal(cbRes.action, 'pv:rs:ck');
    assert.equal(cbRes.reset, true);
    assert.equal(checkedUser, 'ErrAcc');
    assert.equal((await getProviderCircuitState(db, 'fxtwitter')).state, 'closed');

    // pv:rs:bf:<jobId> also routes BEFORE generic pv:rs:
    await createOrUpdateBackfillJob(db, { jobId: 'bf_cb_job', username: 'ErrAcc', requestedCount: 1, deliveredCount: 0, status: 'paused' });
    let ranJobId = null;
    const cbBf = await handleTelegramUpdate(
      {
        callback_query: {
          id: 'cb_pv_bf',
          from: { id: 42 },
          data: 'pv:rs:bf:bf_cb_job',
          message: { message_id: 702, chat: { id: 42, type: 'private' } },
        },
      },
      env,
      {
        fetchImpl: mockTg,
        processBackfillJobFn: async (job) => {
          ranJobId = job.job_id;
          return { jobId: job.job_id, username: 'ErrAcc', fetched: 1, deliveredTweets: 1, deliveredCount: 1, requestedCount: 1, status: 'done', completedReason: 'requested_met' };
        },
      }
    );
    assert.equal(cbBf.action, 'pv:rs:bf');
    assert.equal(ranJobId, 'bf_cb_job');
  }

  // 8) src/time.js, /tz command, colon-safe tz:set:GMT+05:30 & error_ux describeError
  {
    assert.equal(parseTimezoneSpec('Asia/Ho_Chi_Minh').valid, true);
    assert.equal(parseTimezoneSpec('+7').label, 'GMT+7');
    assert.equal(parseTimezoneSpec('UTC+9').label, 'GMT+9');
    assert.equal(parseTimezoneSpec('-05:00').label, 'GMT-5');
    assert.equal(parseTimezoneSpec('GMT+05:30').label, 'GMT+5:30');
    assert.equal(parseTimezoneSpec('Invalid/Zone').valid, false);
    assert.equal(resolveEffectiveTimezoneSpec('', '', 'vi'), 'Asia/Ho_Chi_Minh');
    assert.equal(resolveEffectiveTimezoneSpec('', '', 'en'), 'UTC');
    assert.equal(formatLocalTime('2026-12-27T04:00:00Z', 'GMT+7'), '11:00 (GMT+7)');
    assert.ok(formatWaitAndLocalTime('2026-12-27T04:05:00Z', 'GMT+7', 'vi', Date.parse('2026-12-27T04:02:00Z')).includes('11:05 GMT+7'));

    const desc = describeError(ErrorCodes.FX_404_TRANSIENT, { lang: 'vi', tzSpec: 'Asia/Ho_Chi_Minh', verifiedViaAbout: true });
    assert.equal(desc.retryable, true);
    assert.ok(desc.cause.includes('/about'));
    assert.ok(desc.advice.includes('GMT+7'));

    const db = createMemoryD1();
    const env = { STATE_DB: db, TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '-100111', ADMIN_USER_ID: '42', BOT_LANGUAGE: 'vi' };
    await initStorage(env);
    const mockTg = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 801 } }), { status: 200 });

    const tzCb = await handleTelegramUpdate(
      {
        callback_query: {
          id: 'cb_tz_colon',
          from: { id: 42 },
          data: 'tz:set:GMT+05:30',
          message: { message_id: 801, chat: { id: 42, type: 'private' } },
        },
      },
      env,
      { fetchImpl: mockTg }
    );
    assert.equal(tzCb.ok, true);
    assert.equal(await getEffectiveTimezone(db, env, 'vi'), 'GMT+5:30');
    const badSet = await setTimezone(db, 'Mars/Olympus');
    assert.equal(badSet.ok, false);
  }
});


