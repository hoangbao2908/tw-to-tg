#!/usr/bin/env node
/**
 * tw-to-tg Benchmark Report Generator (v1.2.1)
 *
 * Reads exported metrics JSON (from D1 / Worker logs) or optionally runs read-only
 * `wrangler d1 execute` queries, automatically redacts sensitive values (handles,
 * chat IDs, URLs, secrets), and prints a ready-to-paste README Markdown table.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function printHelp() {
  console.log(`Usage:
  node scripts/benchmark-report.mjs --file <metrics.json> [--version <label>]
  node scripts/benchmark-report.mjs --remote [--binding STATE_DB] [--hours 24] [--version <label>]
  node scripts/benchmark-report.mjs --help

Options:
  --file <path>      Read benchmark JSON snapshot (offline, recommended).
  --remote           Query Cloudflare D1 read-only via wrangler CLI.
  --binding <name>   D1 binding/database name for --remote (default: STATE_DB).
  --hours <n>        Lookback window in hours for --remote (default: 24).
  --version <label>  Optional version label shown in the report header.
  --help             Show this help message.

All @handles, numeric chat IDs, URLs, and secret-like strings are redacted before output.`);
}

export function redactSensitiveText(input) {
  return String(input ?? '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/@[A-Za-z0-9_]{1,32}/g, '@[redacted]')
    .replace(/-100\d{6,}/g, '[redacted-chat]')
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{20,}\b/g, '[redacted-token]')
    .replace(/\b(?:sk|key|sig|tok)[_-][A-Za-z0-9_-]{12,}\b/gi, '[redacted-secret]');
}

function fmtNum(v, digits = 0) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'n/a';
  const n = Number(v);
  return digits > 0 ? n.toFixed(digits) : String(Math.round(n));
}

export function formatMarkdownReport(snapshot = {}) {
  const version = redactSensitiveText(snapshot.version || 'unknown');
  const accounts = fmtNum(snapshot.monitoredAccounts);
  const activeChats = snapshot.activeChats !== undefined ? fmtNum(snapshot.activeChats) : null;
  const cronExpr = redactSensitiveText(snapshot.cron || '*/5 * * * *');
  const windowLabel = redactSensitiveText(snapshot.window || '24h');
  const colo = snapshot.colo ? redactSensitiveText(snapshot.colo) : null;
  const runs = snapshot.pollRuns || {};
  const d1 = snapshot.d1 || {};
  const dl = snapshot.dl || {};
  const providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];

  const metaParts = [
    `Version: \`${version}\``,
    `Monitored accounts: \`${accounts}\``,
    ...(activeChats !== null ? [`Active chats: \`${activeChats}\``] : []),
    `Cron: \`${cronExpr}\``,
    `Window: \`${windowLabel}\``,
    ...(colo ? [`Colo: \`${colo}\``] : []),
  ];

  const hasValue = (v) => v !== undefined && v !== null;
  let dailyRowsWrittenLabel = 'n/a';
  if (hasValue(d1.dailyRowsWritten) && Number.isFinite(Number(d1.dailyRowsWritten))) {
    const base = fmtNum(d1.dailyRowsWritten);
    const dayRaw = typeof d1.dailyRowsWrittenDay === 'string' ? d1.dailyRowsWrittenDay.trim() : '';
    if (dayRaw) {
      const day = redactSensitiveText(dayRaw);
      const currentDayRaw = typeof d1.currentDayUtc === 'string' ? d1.currentDayUtc.trim() : '';
      const staleSuffix = currentDayRaw && currentDayRaw !== dayRaw ? ', prior UTC day' : '';
      dailyRowsWrittenLabel = `${base} (${day} UTC${staleSuffix})`;
    } else {
      dailyRowsWrittenLabel = base;
    }
  }

  const lines = [
    '## Real-World Benchmark Snapshot',
    '',
    `> ${metaParts.join(' | ')}`,
    '> All handles, chat IDs, and URLs are automatically redacted.',
    ...(snapshot.source === 'remote'
      ? [
          '> Remote D1 read-only snapshot. Offline-only metrics (cold-start DDL, idle reads, `/export` size, `/dl` cache hits) are omitted; `poll_runs` retains the latest 200 rows.',
        ]
      : []),
    '',
    '| Metric | Value |',
    '|---|---:|',
    `| Poll runs | ${fmtNum(runs.count)} |`,
    `| Avg poll duration (ms) | ${fmtNum(runs.avgDurationMs, 1)} |`,
    `| Max poll duration (ms) | ${fmtNum(runs.maxDurationMs, 1)} |`,
    `| Total fetched | ${runs.totalFetched !== undefined ? fmtNum(runs.totalFetched) : 'n/a'} |`,
    `| Total delivered | ${fmtNum(runs.totalDelivered)} |`,
    `| Total failed | ${runs.totalFailed !== undefined ? fmtNum(runs.totalFailed) : 'n/a'} |`,
    `| Avg subrequests / run | ${runs.avgSubreq !== undefined ? fmtNum(runs.avgSubreq, 2) : 'n/a'} |`,
    `| Max subrequests / run | ${runs.maxSubreq !== undefined ? fmtNum(runs.maxSubreq) : 'n/a'} |`,
    `| Tracked media rows (\`sent_media\`) | ${d1.trackedMedia !== undefined ? fmtNum(d1.trackedMedia) : 'n/a'} |`,
    `| D1 database size (KB) | ${d1.dbSizeKb !== undefined ? fmtNum(d1.dbSizeKb, 1) : 'n/a'} |`,
    ...(hasValue(d1.idleColdStartDdl) ? [`| Idle cold-start DDL/PRAGMA | ${fmtNum(d1.idleColdStartDdl)} |`] : []),
    ...(hasValue(d1.idleTickReads) ? [`| Idle tick D1 reads | ${fmtNum(d1.idleTickReads)} |`] : []),
    `| Daily D1 rows written | ${dailyRowsWrittenLabel} |`,
    ...(hasValue(snapshot.exportSizeKb) ? [`| \`GET /export\` payload (KB) | ${fmtNum(snapshot.exportSizeKb, 1)} |`] : []),
    ...(hasValue(dl.expiredRefreshHits)
      ? [`| \`/dl\` upstream refresh hits (expired link) | ${fmtNum(dl.expiredRefreshHits)} |`]
      : []),
  ];

  if (providers.length) {
    lines.push(
      '',
      '| Provider | Requests | OK % | Empty 200 | Bad Schema | Errors | Avg Latency (ms) |',
      '|---|---:|---:|---:|---:|---:|---:|'
    );
    for (const p of providers) {
      const name = redactSensitiveText(p.provider || p.provider_name || 'unknown');
      const total = Number(p.totalRequests ?? p.total_requests ?? 0);
      const ok = Number(p.successCount ?? p.success_count ?? p.okCount ?? p.ok_count ?? 0);
      const okPct = total > 0 ? ((ok / total) * 100).toFixed(2) : '0.00';
      const empty200 = Number(p.empty200Count ?? p.empty_200_count ?? 0);
      const badSchema = Number(p.badSchemaCount ?? p.bad_schema_count ?? 0);
      const fail = Number(p.failureCount ?? p.failure_count ?? p.failCount ?? p.fail_count ?? 0);
      const totalLatency = Number(p.totalLatencyMs ?? p.total_latency_ms ?? NaN);
      const avgLat =
        Number.isFinite(p.avgLatencyMs)
          ? Number(p.avgLatencyMs).toFixed(1)
          : Number.isFinite(totalLatency) && total > 0
            ? (totalLatency / total).toFixed(1)
            : 'n/a';
      lines.push(`| \`${name}\` | ${total} | ${okPct}% | ${empty200} | ${badSchema} | ${fail} | ${avgLat} |`);
    }
  }

  return lines.join('\n');
}

function queryRemoteD1(binding, sql) {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'npx.cmd' : 'npx';
  const safeSql = isWin ? `"${sql.replace(/"/g, '\\"')}"` : sql;
  const out = execFileSync(
    cmd,
    ['wrangler', 'd1', 'execute', binding, '--remote', '--json', '--command', safeSql],
    { encoding: 'utf8', shell: isWin, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const parsed = JSON.parse(out);
  return {
    results: parsed?.[0]?.results || [],
    meta: parsed?.[0]?.meta || {},
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    printHelp();
    return;
  }

  const versionIdx = args.indexOf('--version');
  const versionArg = versionIdx !== -1 && args[versionIdx + 1] ? args[versionIdx + 1] : null;

  const fileIdx = args.indexOf('--file');
  if (fileIdx !== -1) {
    const filePath = args[fileIdx + 1];
    if (!filePath) {
      console.error('Missing path after --file');
      process.exit(1);
    }
    const raw = fs.readFileSync(path.resolve(process.cwd(), filePath), 'utf8');
    const snapshot = JSON.parse(raw);
    if (versionArg) {
      snapshot.version = versionArg;
    }
    console.log(formatMarkdownReport(snapshot));
    return;
  }

  if (args.includes('--remote')) {
    const bindingIdx = args.indexOf('--binding');
    const binding = bindingIdx !== -1 && args[bindingIdx + 1] ? args[bindingIdx + 1] : 'STATE_DB';
    const hoursIdx = args.indexOf('--hours');
    const hours = Math.max(1, Math.min(720, Number(hoursIdx !== -1 ? args[hoursIdx + 1] : 24) || 24));
    const cutoffIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();

    const runsQ = queryRemoteD1(
      binding,
      `SELECT COUNT(*) AS count, ROUND(AVG(duration_ms), 1) AS avg_ms, MAX(duration_ms) AS max_ms, SUM(delivered) AS total_delivered, SUM(fetched) AS total_fetched, SUM(failed) AS total_failed, ROUND(AVG(subrequests_used), 2) AS avg_subreq, MAX(subrequests_used) AS max_subreq FROM poll_runs WHERE started_at >= '${cutoffIso}'`
    );
    const provQ = queryRemoteD1(
      binding,
      'SELECT provider_name, total_requests, success_count, failure_count, empty_200_count, bad_schema_count, total_latency_ms FROM provider_metrics ORDER BY total_requests DESC'
    );
    const accQ = queryRemoteD1(binding, 'SELECT COUNT(*) AS cnt FROM accounts WHERE is_monitored = 1');
    const chatQ = queryRemoteD1(binding, "SELECT COUNT(*) AS cnt FROM recipient_chats WHERE status = 'active'");
    const mediaQ = queryRemoteD1(binding, 'SELECT COUNT(*) AS cnt FROM sent_media');
    const d1WriteQ = queryRemoteD1(binding, "SELECT value FROM settings WHERE key = 'daily_d1_writes' LIMIT 1");
    let dailyRowsWritten = null;
    let dailyRowsWrittenDay = null;
    try {
      const parsed = JSON.parse(d1WriteQ.results?.[0]?.value || '{}');
      if (Number.isFinite(Number(parsed.rowsWritten))) dailyRowsWritten = Number(parsed.rowsWritten);
      if (typeof parsed.day === 'string' && parsed.day.trim()) dailyRowsWrittenDay = parsed.day.trim();
    } catch {
      dailyRowsWritten = null;
      dailyRowsWrittenDay = null;
    }

    const sizeBytes = Number(runsQ.meta?.size_after);
    const r = runsQ.results?.[0] || {};
    console.log(
      formatMarkdownReport({
        source: 'remote',
        version: versionArg || 'remote',
        monitoredAccounts: Number(accQ.results?.[0]?.cnt || 0),
        activeChats: Number(chatQ.results?.[0]?.cnt || 0),
        colo: runsQ.meta?.served_by_colo || null,
        window: `${hours}h`,
        pollRuns: {
          count: Number(r.count || 0),
          avgDurationMs: r.avg_ms === null || r.avg_ms === undefined ? null : Number(r.avg_ms),
          maxDurationMs: r.max_ms === null || r.max_ms === undefined ? null : Number(r.max_ms),
          totalFetched: Number(r.total_fetched || 0),
          totalDelivered: Number(r.total_delivered || 0),
          totalFailed: Number(r.total_failed || 0),
          avgSubreq: r.avg_subreq === null || r.avg_subreq === undefined ? null : Number(r.avg_subreq),
          maxSubreq: r.max_subreq === null || r.max_subreq === undefined ? null : Number(r.max_subreq),
        },
        d1: {
          trackedMedia: Number(mediaQ.results?.[0]?.cnt || 0),
          dbSizeKb: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes / 1024 : null,
          dailyRowsWritten,
          dailyRowsWrittenDay,
          currentDayUtc: new Date().toISOString().slice(0, 10),
        },
        providers: provQ.results,
      })
    );
    return;
  }

  printHelp();
  process.exit(1);
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isCli) {
  main();
}
