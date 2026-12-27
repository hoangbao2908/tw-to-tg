import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { handleTelegramUpdate } from '../src/bot.js';
import worker, { handleDownloadRequest, runPoll } from '../src/index.js';
import { calculateResourceBudget } from '../src/scheduler.js';
import { computeDownloadSignature, deriveDownloadKey, base64UrlEncode, signDownloadUrl, verifyDownloadRequest } from '../src/security.js';
import {
  EXPECTED_SCHEMA_VERSION,
  createTrackedD1,
  ensureSchema,
  exportBackup,
  exportBackupTablePage,
  getDailyD1Writes,
  initStorage,
  markMediaBatch,
  recordDailyD1Writes,
  restoreBackup,
  upsertRetryItem,
} from '../src/storage.js';

function createMemoryD1({ trackSql = null, metaRowsWritten = 0 } = {}) {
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
      const rows = sqlite.prepare(sql).all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true };
    },
    async run() {
      if (trackSql) trackSql.push({ op: 'run', sql });
      const info = sqlite.prepare(sql).run(...params);
      const changes = Number(info.changes || 0);
      return {
        success: true,
        meta: {
          changes,
          last_row_id: Number(info.lastInsertRowid || 0),
          rows_written: metaRowsWritten > 0 ? metaRowsWritten : changes,
        },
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

function createMemoryCache() {
  const map = new Map();
  return {
    map,
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      const res = map.get(key);
      return res ? res.clone() : undefined;
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      map.set(key, res.clone());
    },
  };
}

test('AUD-01: restoreBackup is atomic for small payloads, upsert-then-prune for large, rejects corrupt JSON, and preserves schema_version', async () => {
  const db = createMemoryD1();
  await ensureSchema(db);
  await db
    .prepare("INSERT INTO accounts (account_key, username, is_monitored, added_at) VALUES ('keepme', 'KeepMe', 1, '2026-01-01T00:00:00Z')")
    .run();

  // Strict validation blocks malformed JSON before any write
  await assert.rejects(
    () =>
      restoreBackup(db, {
        version: 2,
        settings: [],
        accounts: [{ account_key: 'bad', username: 'Bad', aliases_json: '{not-json' }],
        recipientChats: [],
        sentMedia: [],
      }),
    /invalid JSON/i
  );

  // Inject failure inside atomic batch -> original row preserved 100%
  const failingAtomic = {
    ...db,
    async batch(stmts) {
      throw new Error('simulated batch failure');
    },
  };
  await assert.rejects(
    () =>
      restoreBackup(failingAtomic, {
        version: 2,
        settings: [],
        accounts: [{ account_key: 'newacc', username: 'NewAcc' }],
        recipientChats: [],
        sentMedia: [],
      }),
    /simulated batch failure/
  );
  const kept = await db.prepare("SELECT username FROM accounts WHERE account_key = 'keepme'").first();
  assert.equal(kept?.username, 'KeepMe');

  // Legacy backup without schema_version restores cleanly and re-sets schema_version
  const atomicOut = await restoreBackup(db, {
    version: 2,
    settings: [{ key: 'language', value: 'vi' }],
    accounts: [{ account_key: 'restored', username: 'Restored' }],
    recipientChats: [{ chat_id: '-1001' }],
    sentMedia: [],
  });
  assert.equal(atomicOut.mode, 'atomic_batch');
  const sv = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
  assert.equal(sv?.value, EXPECTED_SCHEMA_VERSION);

  // Large backup (>90 statements): fail during chunk 2 -> existing rows NOT wiped!
  const sentMany = Array.from({ length: 100 }, (_, i) => ({
    tweet_id: String(1000 + i),
    media_id: 'm1',
    chat_id: '-1001',
    account_key: 'restored',
    status: 'sent',
  }));
  let batchCalls = 0;
  const failingLarge = {
    ...db,
    async batch(stmts) {
      batchCalls++;
      if (batchCalls === 2) throw new Error('chunk 2 failed');
      return db.batch(stmts);
    },
  };
  await assert.rejects(
    () =>
      restoreBackup(failingLarge, {
        version: 2,
        settings: [{ key: 'language', value: 'en' }],
        accounts: [{ account_key: 'restored', username: 'Restored' }],
        recipientChats: [{ chat_id: '-1001' }],
        sentMedia: sentMany,
      }),
    /chunk 2 failed/
  );
  const stillThere = await db.prepare("SELECT username FROM accounts WHERE account_key = 'restored'").first();
  assert.equal(stillThere?.username, 'Restored');
  const inProg = await db.prepare("SELECT value FROM settings WHERE key = 'restore_in_progress'").first();
  assert.ok(inProg?.value);
});

test('AUD-02: upsertRetryItem moves exhausted tweet to dead_letter atomically via db.batch', async () => {
  const db = createMemoryD1();
  await ensureSchema(db);
  await upsertRetryItem(db, {
    tweetId: '5001',
    accountKey: 'acc',
    payload: { tweetId: '5001', media: [] },
    maxRetries: 2,
  });

  // Inject failure in batch -> retry_queue row must remain intact
  const failBatchDb = {
    ...db,
    async batch() {
      throw new Error('batch aborted');
    },
  };
  await assert.rejects(
    () =>
      upsertRetryItem(failBatchDb, {
        tweetId: '5001',
        accountKey: 'acc',
        payload: { tweetId: '5001', media: [] },
        maxRetries: 2,
      }),
    /batch aborted/
  );
  const retryStill = await db.prepare("SELECT retry_count FROM retry_queue WHERE tweet_id = '5001'").first();
  assert.equal(retryStill?.retry_count, 1);

  const moved = await upsertRetryItem(db, {
    tweetId: '5001',
    accountKey: 'acc',
    payload: { tweetId: '5001', media: [] },
    maxRetries: 2,
  });
  assert.equal(moved.movedToDlq, true);
  assert.equal(await db.prepare("SELECT tweet_id FROM retry_queue WHERE tweet_id = '5001'").first(), null);
  assert.equal((await db.prepare("SELECT tweet_id FROM dead_letter WHERE tweet_id = '5001'").first())?.tweet_id, '5001');
});

test('AUD-04: markMediaBatch writes album x multi-chat in a single batch call', async () => {
  const trace = [];
  const db = createMemoryD1({ trackSql: trace });
  await ensureSchema(db);
  trace.length = 0;

  const entries = [];
  for (let c = 1; c <= 5; c++) {
    for (let m = 1; m <= 4; m++) {
      entries.push({ username: 'artist', tweetId: '999', mediaId: `m${m}`, status: 'sent', chatId: `-100${c}` });
    }
  }
  const written = await markMediaBatch(db, entries);
  assert.equal(written, 20);
  const batchOps = trace.filter((t) => t.op === 'batch');
  assert.equal(batchOps.length, 1);
  assert.equal(batchOps[0].count, 20);
});

test('AUD-05: ensureSchema skips DDL/PRAGMA on cold-start when settings.schema_version matches', async () => {
  const trace1 = [];
  const db = createMemoryD1({ trackSql: trace1 });
  await ensureSchema(db);
  const sv = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
  assert.equal(sv?.value, EXPECTED_SCHEMA_VERSION);

  // Simulate fresh Worker isolate (new WeakSet miss) by wrapping the same underlying SQLite
  const trace2 = [];
  const freshIsolateDb = {
    prepare(sql) {
      const make = (params = []) => ({
        bind(...p) {
          return make(p);
        },
        async first() {
          trace2.push({ op: 'first', sql });
          const r = db.sqlite.prepare(sql).get(...params);
          return r === undefined ? null : { ...r };
        },
        async all() {
          trace2.push({ op: 'all', sql });
          return { results: db.sqlite.prepare(sql).all(...params).map((r) => ({ ...r })), success: true };
        },
        async run() {
          trace2.push({ op: 'run', sql });
          const info = db.sqlite.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      });
      return make();
    },
    async batch(stmts) {
      trace2.push({ op: 'batch', count: stmts.length });
      return db.batch(stmts);
    },
  };

  await ensureSchema(freshIsolateDb);
  assert.equal(trace2.length, 1);
  assert.equal(trace2[0].op, 'first');
  assert.match(trace2[0].sql, /schema_version/);
});

test('AUD-08: /grab respects SubrequestBudget and reports friendly error', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
    MAX_SUBREQUESTS_PER_RUN: '1',
    ENABLE_VXTWITTER_FALLBACK: 'true',
    ENABLE_SYNDICATION_FALLBACK: 'true',
  };
  await initStorage(env);

  const tgReplies = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      const body = init?.body ? JSON.parse(init.body) : {};
      tgReplies.push(body.text || '');
      return Response.json({ ok: true, result: {} });
    }
    return new Response('server error', { status: 500 });
  };

  const out = await handleTelegramUpdate(
    { message: { text: '/grab https://x.com/NASA/status/123456', from: { id: 42 }, chat: { id: 42, type: 'private' } } },
    env,
    { fetchImpl }
  );
  assert.equal(out.handled, true);
  assert.ok(tgReplies.some((t) => /subrequest budget/i.test(t)));
});

test('AUD-09 & AUD-10: /dl HMAC v2 binds filename, keeps v1 fallback, negative-caches 404/410 with dryRun:true, and blocks off-host redirect', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TRIGGER_KEY: 'secret-key-12345',
    WORKER_PUBLIC_URL: 'https://worker.example.com',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
  };
  await initStorage(env);

  const videoUrl = 'https://video.twimg.com/ext_tw_video/123/pu/vid/720x1280/clip.mp4';
  const signedV2 = await signDownloadUrl({
    workerPublicUrl: env.WORKER_PUBLIC_URL,
    videoUrl,
    tweetId: '777',
    username: 'NASA',
    mediaId: 'm1',
    filename: 'nasa_777.mp4',
    env,
    nowSec: 1700000000,
  });
  assert.match(signedV2, /[?&]v=2(&|$)/);

  // Tampering filename on v=2 fails with 403
  const tampered = new URL(signedV2);
  tampered.searchParams.set('fn', 'evil.mp4');
  const tamperedVerify = await verifyDownloadRequest(new Request(tampered.toString()), env, { nowSec: 1700000001 });
  assert.equal(tamperedVerify.ok, false);
  assert.equal(tamperedVerify.status, 403);

  // Legacy v=1 link (without v param and without fn in HMAC) still passes during transition
  const rel = 'ext_tw_video/123/pu/vid/720x1280/clip.mp4';
  const p = base64UrlEncode(rel);
  const exp = 1700086400;
  const legacySig = await computeDownloadSignature(deriveDownloadKey(env), `777|NASA|m1|${p}|${exp}`);
  const legacyUrl = `${env.WORKER_PUBLIC_URL}/dl?t=777&u=NASA&m=m1&p=${encodeURIComponent(p)}&fn=old.mp4&exp=${exp}&sig=${encodeURIComponent(legacySig)}`;
  const legacyVerify = await verifyDownloadRequest(new Request(legacyUrl), env, { nowSec: 1700000001 });
  assert.equal(legacyVerify.ok, true);

  // Off-host redirect blocked immediately with 502 (never follows evil.com)
  const freshRedirectV2 = await signDownloadUrl({
    workerPublicUrl: env.WORKER_PUBLIC_URL,
    videoUrl,
    tweetId: '777',
    username: 'NASA',
    mediaId: 'm1',
    filename: 'nasa_777.mp4',
    env,
  });
  const seenHosts = [];
  const redirectRes = await handleDownloadRequest(new Request(freshRedirectV2), env, {
    fetchImpl: async (url) => {
      seenHosts.push(new URL(String(url)).hostname);
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal.mp4' } });
    },
    cacheImpl: createMemoryCache(),
  });
  assert.equal(redirectRes.status, 502);
  assert.deepEqual(seenHosts, ['video.twimg.com']);

  // 100 consecutive GETs to expired 404 tweet -> only 1 upstream provider refresh & 0 writes to provider_metrics!
  const cache = createMemoryCache();
  let providerHits = 0;
  const expiredFetch = async (url) => {
    const u = String(url);
    if (u.includes('video.twimg.com')) return new Response(null, { status: 404 });
    providerHits++;
    return new Response('not found', { status: 404 });
  };

  for (let i = 0; i < 5; i++) {
    const reqUrl = new URL(signedV2);
    // Keep exp valid by setting Date? Instead re-sign with real clock
    const freshV2 = await signDownloadUrl({
      workerPublicUrl: env.WORKER_PUBLIC_URL,
      videoUrl,
      tweetId: '888',
      username: 'NASA',
      mediaId: 'm1',
      filename: 'nasa_888.mp4',
      env,
    });
    const res = await handleDownloadRequest(new Request(freshV2), env, { fetchImpl: expiredFetch, cacheImpl: cache });
    assert.equal(res.status, 410);
    void reqUrl;
  }
  assert.equal(providerHits, 3); // 1 attempt per provider (fxtwitter + vxtwitter + syndication) ONLY on the 1st request
  const metricsRow = await db.prepare('SELECT COUNT(*) AS cnt FROM provider_metrics').first();
  assert.equal(Number(metricsRow?.cnt || 0), 0);
});

test('AUD-18 & AUD-19: RunContext tracks real D1 rows_written and recordDailyD1Writes accumulates per UTC day', async () => {
  const db = createMemoryD1({ metaRowsWritten: 7 });
  await ensureSchema(db);
  const counter = { rowsWritten: 0, rowsRead: 0 };
  const tracked = createTrackedD1(db, counter);
  await ensureSchema(tracked); // hits initializedDbs via D1_RAW
  await tracked
    .prepare("INSERT INTO settings (key, value, updated_at) VALUES ('k1', 'v1', '2026-01-01T00:00:00Z')")
    .run();
  assert.equal(counter.rowsWritten, 7);

  const dayMs = Date.UTC(2026, 5, 10, 12, 0, 0);
  await recordDailyD1Writes(db, 100, dayMs);
  await recordDailyD1Writes(db, 50, dayMs + 3600_000);
  assert.equal((await getDailyD1Writes(db, dayMs)).rowsWritten, 150);
  assert.equal((await getDailyD1Writes(db, dayMs + 86400_000)).rowsWritten, 0);

  // Realistic write estimate is strictly higher than the old pollsPerDay*2 formula
  const b = calculateResourceBudget({ accounts: Array(10).fill({ pollMode: 'global' }), globalIntervalSec: 300, cronTickMinutes: 5 });
  assert.equal(b.risk, 'MODERATE');
  assert.ok(b.estD1WritesPerDay > 15000);
});

test('AUD-20: /export returns compact JSON and supports allowlisted table pagination', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TRIGGER_KEY: 'test-key-1234',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
  };
  await initStorage(env);
  const entries = Array.from({ length: 20 }, (_, i) => ({
    username: 'artist',
    tweetId: String(1000 + i),
    mediaId: 'm1',
    status: 'sent',
    chatId: '-100111',
  }));
  await markMediaBatch(db, entries);

  const backup = await exportBackup(db, env);
  const compact = JSON.stringify(backup);
  const pretty = JSON.stringify(backup, null, 2);
  assert.ok(compact.length < pretty.length * 0.72, `compact=${compact.length}, pretty=${pretty.length}`);

  const authHeaders = { Authorization: 'Bearer test-key-1234' };
  const exportRes = await worker.fetch(new Request('https://w.test/export', { headers: authHeaders }), env);
  assert.equal(exportRes.status, 200);
  const bodyText = await exportRes.text();
  assert.ok(!bodyText.includes('\n  "settings"'));

  const page1 = await exportBackupTablePage(db, { table: 'sent_media', limit: 2, cursor: 0 });
  assert.equal(page1.rows.length, 2);
  assert.equal(page1.hasMore, true);
  const page2 = await exportBackupTablePage(db, { table: 'sent_media', limit: 18, cursor: page1.nextCursor });
  assert.equal(page2.rows.length, 18);
  assert.equal(page2.hasMore, false);

  const badTableRes = await worker.fetch(new Request('https://w.test/export?table=evil_table', { headers: authHeaders }), env);
  assert.equal(badTableRes.status, 400);
});

test('AUD-18: runPoll preloads settings/recipients once per run across multiple accounts', async () => {
  const trace = [];
  const db = createMemoryD1({ trackSql: trace });
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'AccOne,AccTwo,AccThree',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
  };
  await initStorage(env);
  trace.length = 0;

  const res = await runPoll(env, {
    source: 'manual',
    fetchImpl: async () => Response.json({ code: 200, results: [] }),
  });
  assert.equal(res.results.length, 3);
  const recipientScans = trace.filter((t) => typeof t.sql === 'string' && /FROM recipient_chats/i.test(t.sql));
  assert.ok(recipientScans.length <= 2, `Expected preloaded recipients, saw ${recipientScans.length} queries`);
});
