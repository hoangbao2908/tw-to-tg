import { DatabaseSync } from 'node:sqlite';

/**
 * Shared in-memory Cloudflare D1 test double with read/write counters.
 */
export function createMemoryD1({ trackSql = null, metaRowsWritten = 0 } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { reads: 0, writes: 0, batches: 0 };

  const makeStmt = (sql, params = []) => ({
    sql,
    bind(...nextParams) {
      return makeStmt(sql, nextParams);
    },
    async first() {
      stats.reads++;
      if (trackSql) trackSql.push({ op: 'first', sql });
      const row = sqlite.prepare(sql).get(...params);
      return row === undefined ? null : { ...row };
    },
    async all() {
      stats.reads++;
      if (trackSql) trackSql.push({ op: 'all', sql });
      const rows = sqlite.prepare(sql).all(...params).map((r) => ({ ...r }));
      return { results: rows, success: true };
    },
    async run() {
      stats.writes++;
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
    stats,
    resetStats() {
      stats.reads = 0;
      stats.writes = 0;
      stats.batches = 0;
    },
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(statements) {
      stats.batches++;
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
