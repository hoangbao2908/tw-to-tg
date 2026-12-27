import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { EXPECTED_SCHEMA_VERSION, ensureSchema } from '../src/storage.js';
import { createMemoryD1 } from './helpers/memory_d1.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');

test('schema parity 0001 -> 0007 matches consolidated schema.sql exactly', () => {
  const dbA = new DatabaseSync(':memory:');
  const dbB = new DatabaseSync(':memory:');

  dbA.exec(fs.readFileSync(path.join(WORKER_ROOT, 'schema.sql'), 'utf8'));
  const migrations = fs
    .readdirSync(path.join(WORKER_ROOT, 'migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.ok(migrations.includes('0007_text_voice_and_chat_media_types.sql'));

  for (const mig of migrations) {
    dbB.exec(fs.readFileSync(path.join(WORKER_ROOT, 'migrations', mig), 'utf8'));
  }

  const tablesA = dbA.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const tablesB = dbB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  assert.deepEqual(tablesA, tablesB);

  for (const t of tablesA) {
    const colsA = dbA.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name).sort();
    const colsB = dbB.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name).sort();
    assert.deepEqual(colsA, colsB, `Column mismatch on ${t}`);
  }
});

test('cold-start ensureSchema uses single settings.schema_version read when already at v7', async () => {
  const db = createMemoryD1();
  await ensureSchema(db);
  const sv = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
  assert.equal(sv?.value, EXPECTED_SCHEMA_VERSION);

  const trace = [];
  const freshIsolate = {
    prepare(sql) {
      const mk = (params = []) => ({
        bind(...p) {
          return mk(p);
        },
        async first() {
          trace.push({ op: 'first', sql });
          const row = db.sqlite.prepare(sql).get(...params);
          return row === undefined ? null : { ...row };
        },
        async all() {
          trace.push({ op: 'all', sql });
          return { results: db.sqlite.prepare(sql).all(...params).map((r) => ({ ...r })), success: true };
        },
        async run() {
          trace.push({ op: 'run', sql });
          const info = db.sqlite.prepare(sql).run(...params);
          return { success: true, meta: { changes: Number(info.changes || 0) } };
        },
      });
      return mk();
    },
    async batch(stmts) {
      trace.push({ op: 'batch', count: stmts.length });
      return db.batch(stmts);
    },
  };

  await ensureSchema(freshIsolate);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].op, 'first');
  assert.match(trace[0].sql, /schema_version/);
});
