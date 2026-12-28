import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatMarkdownReport, redactSensitiveText } from '../scripts/benchmark-report.mjs';
import { runPoll } from '../src/index.js';
import { acquirePollLock, initStorage, releasePollLock } from '../src/storage.js';
import { safeCallbackData } from '../src/utils/callback.js';
import { normalizeAllowedBaseUrl } from '../src/utils/url.js';
import { createMemoryD1 } from './helpers/memory_d1.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.join(WORKER_ROOT, 'src');

function listJsFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFilesRecursive(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out.sort();
}

test('v1.2.1 atomic acquirePollLock race allows exactly 1 winner and permits takeover after expiry', async () => {
  const db = createMemoryD1();
  await initStorage({ STATE_DB: db, TELEGRAM_BOT_TOKEN: '1:T', TELEGRAM_CHAT_ID: '-1001' });
  db.resetStats();

  const [winA, winB] = await Promise.all([
    acquirePollLock(db, 'poll', 'run_a', 'cron', 90),
    acquirePollLock(db, 'poll', 'run_b', 'manual', 90),
  ]);
  assert.equal((winA ? 1 : 0) + (winB ? 1 : 0), 1, 'Exactly one caller must acquire lock');
  // Each acquirePollLock performs a single atomic SQL statement (1 write, 0 extra reads)
  assert.equal(db.stats.reads, 0);
  assert.equal(db.stats.writes, 2);

  // Force lock expiry in the past and verify takeover succeeds
  await db.prepare("UPDATE poll_locks SET expires_at = '2020-01-01T00:00:00.000Z' WHERE lock_name = 'poll'").run();
  const tookOver = await acquirePollLock(db, 'poll', 'run_c', 'cron', 90);
  assert.equal(tookOver, true);
  await releasePollLock(db, 'poll', 'run_c');
});

test('v1.2.1 safeCallbackData enforces UTF-8 <= 64 bytes without silent truncation', () => {
  assert.equal(safeCallbackData('rt:t:', '-100123_45:artist'), 'rt:t:-100123_45:artist');
  assert.throws(() => safeCallbackData('bf:rt:', 'x'.repeat(62)), RangeError);
  // Multi-byte UTF-8 characters (Vietnamese / emoji) counted by byte length, not .length
  assert.throws(() => safeCallbackData('k:', 'đ'.repeat(35)), RangeError);
});

test('v1.2.1 normalizeAllowedBaseUrl enforces https and blocks SSRF/private IPs', () => {
  assert.equal(normalizeAllowedBaseUrl('https://api.fxtwitter.com/'), 'https://api.fxtwitter.com');
  assert.equal(normalizeAllowedBaseUrl('http://localhost:8787/'), 'http://localhost:8787');
  assert.equal(normalizeAllowedBaseUrl('http://127.0.0.1:8081/'), 'http://127.0.0.1:8081');
  assert.equal(normalizeAllowedBaseUrl('http://evil.example.com'), null);
  assert.equal(normalizeAllowedBaseUrl('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(normalizeAllowedBaseUrl('https://10.0.0.1'), null);
  assert.equal(normalizeAllowedBaseUrl('https://192.168.1.1'), null);
  assert.equal(normalizeAllowedBaseUrl('javascript:alert(1)'), null);
  assert.equal(normalizeAllowedBaseUrl('file:///etc/passwd'), null);
});

test('v1.2.1 src/**/*.js has zero circular imports, clean module sizes, and zero-auth compliance', () => {
  const files = listJsFilesRecursive(SRC_ROOT);
  const graph = new Map();
  const forbiddenTokens = [
    'Set-Cookie',
    'X-Guest-Token',
    'auth_token',
    'ct0',
    'X_COOKIE',
    'TWITTER_BEARER_TOKEN',
    'X_PASSWORD',
    'api.twitter.com/2/',
    'api.x.com/2/',
    "'Cookie':",
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    // Zero-auth recursive scan
    for (const token of forbiddenTokens) {
      assert.equal(content.includes(token), false, `Forbidden zero-auth token "${token}" found in ${file}`);
    }

    // Enforce module size limit for newly split src/storage/* and src/utils/*
    const rel = path.relative(SRC_ROOT, file).replace(/\\/g, '/');
    if (rel.startsWith('storage/') || rel.startsWith('utils/')) {
      const lineCount = content.split(/\r?\n/).length;
      assert.ok(lineCount <= 750, `Module ${rel} has ${lineCount} lines (expected <= 750)`);
    }

    // Parse static relative ESM imports/exports
    const deps = [];
    const importRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(content)) !== null) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (fs.existsSync(target)) deps.push(target);
    }
    graph.set(file, deps);
  }

  // DFS cycle detection
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    if (visiting.has(node)) {
      const idx = stack.indexOf(node);
      cycles.push(stack.slice(idx).concat(node).map((p) => path.relative(SRC_ROOT, p).replace(/\\/g, '/')).join(' -> '));
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      dfs(dep, stack);
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
  };
  for (const f of files) dfs(f, []);
  assert.deepEqual(cycles, [], `Circular imports detected:\n${cycles.join('\n')}`);
});

test('v1.2.1 empty poll of 1 account stays inside D1 query/write budget', async () => {
  const db = createMemoryD1();
  const env = {
    STATE_DB: db,
    TARGET_ACCOUNTS: 'QuietAcc',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
  };
  await initStorage(env);
  await db
    .prepare(
      "INSERT INTO accounts (account_key, username, is_monitored, last_tweet_id, last_checked_at, added_at) VALUES ('quietacc', 'QuietAcc', 1, '100', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')"
    )
    .run();
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('accounts_seeded', 'true', '2026-01-01T00:00:00Z')")
    .run();
  await db
    .prepare("INSERT OR REPLACE INTO recipient_chats (chat_id, status, added_at) VALUES ('-100111', 'active', '2026-01-01T00:00:00Z')")
    .run();
  await db
    .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('recipients_seeded', 'true', '2026-01-01T00:00:00Z')")
    .run();

  db.resetStats();
  const res = await runPoll(env, {
    source: 'cron',
    sendDelayMs: 0,
    fetchImpl: async () => Response.json({ code: 200, results: [] }),
  });
  assert.equal(res.results.length, 1);
  // Real v1.2.1 baseline for a single non-idle cron poll (includes RunContext preload, queues, CBs, maintenance).
  assert.ok(db.stats.reads <= 42, `Expected <= 42 D1 reads, got ${db.stats.reads}`);
  assert.ok(db.stats.writes <= 16, `Expected <= 16 D1 writes, got ${db.stats.writes}`);
});

test('v1.2.1 benchmark-report.mjs redacts sensitive identifiers and produces Markdown table', () => {
  const sample = {
    version: '1.2.1',
    monitoredAccounts: 10,
    cron: '*/5 * * * *',
    window: '24h',
    pollRuns: { count: 288, avgDurationMs: 142.4, maxDurationMs: 890, totalDelivered: 42 },
    d1: { idleColdStartDdl: 0, idleTickReads: 3, dailyRowsWritten: 18420 },
    exportSizeKb: 128.5,
    dl: { expiredRefreshHits: 1 },
    providers: [{ provider_name: 'fxtwitter @secret_handle -100999888777 https://private.example/x', total_requests: 100, ok_count: 98, empty_200_count: 1, fail_count: 1 }],
  };
  const md = formatMarkdownReport(sample);
  assert.match(md, /\| Metric \| Value \|/);
  assert.match(md, /142\.4/);
  assert.match(md, /Idle cold-start DDL\/PRAGMA/);
  assert.match(md, /Idle tick D1 reads/);
  assert.match(md, /GET \/export/);
  assert.match(md, /\/dl/);
  assert.ok(!md.includes('@secret_handle'));
  assert.ok(!md.includes('-100999888777'));
  assert.ok(!md.includes('https://private.example/x'));
  assert.equal(redactSensitiveText('hi @myuser -100123456789'), 'hi @[redacted] [redacted-chat]');

  const remoteMd = formatMarkdownReport({
    source: 'remote',
    version: 'v1.2.1',
    monitoredAccounts: 6,
    cron: '*/5 * * * *',
    window: '24h',
    pollRuns: { count: 200, avgDurationMs: 120.5, maxDurationMs: 500, totalDelivered: 5 },
    d1: { dailyRowsWritten: 350, dailyRowsWrittenDay: '2026-12-28', currentDayUtc: '2026-12-28' },
  });
  assert.match(remoteMd, /Remote D1 read-only snapshot\./);
  assert.match(remoteMd, /\| Daily D1 rows written \| 350 \(2026-12-28 UTC\) \|/);
  assert.ok(!remoteMd.includes('Idle cold-start DDL/PRAGMA'));
  assert.ok(!remoteMd.includes('Idle tick D1 reads'));
  assert.ok(!remoteMd.includes('| `GET /export` payload (KB) |'));
  assert.ok(!remoteMd.includes('| `/dl` upstream refresh hits (expired link) |'));

  const staleRemoteMd = formatMarkdownReport({
    source: 'remote',
    version: 'v1.2.1',
    monitoredAccounts: 6,
    cron: '*/5 * * * *',
    window: '24h',
    pollRuns: { count: 200, avgDurationMs: 120.5, maxDurationMs: 500, totalDelivered: 5 },
    d1: { dailyRowsWritten: 350, dailyRowsWrittenDay: '2026-12-27', currentDayUtc: '2026-12-28' },
  });
  assert.match(staleRemoteMd, /\| Daily D1 rows written \| 350 \(2026-12-27 UTC, prior UTC day\) \|/);

  const tmpFile = path.join(os.tmpdir(), `tw-to-tg-bench-${Date.now()}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(sample));
  try {
    const cliOut = execFileSync(process.execPath, [path.join(WORKER_ROOT, 'scripts/benchmark-report.mjs'), '--file', tmpFile], {
      encoding: 'utf8',
    });
    assert.match(cliOut, /Real-World Benchmark Snapshot/);
    assert.ok(!cliOut.includes('@secret_handle'));

    const versionedOut = execFileSync(
      process.execPath,
      [path.join(WORKER_ROOT, 'scripts/benchmark-report.mjs'), '--file', tmpFile, '--version', 'v1.2.1 @leak'],
      { encoding: 'utf8' }
    );
    assert.match(versionedOut, /Version: `v1\.2\.1 @\[redacted\]`/);
    assert.ok(!versionedOut.includes('@leak'));
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});
