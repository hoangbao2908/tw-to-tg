#!/usr/bin/env node
/**
 * Manual live smoke check for zero-auth providers.
 * Intentionally NOT wired into GitHub Actions CI to avoid rate-limiting shared CI runners.
 *
 * Usage:
 *   npm run smoke:providers
 *   node scripts/smoke-providers.mjs SpaceX
 */
import { fetchSingleStatusDetailed, fetchUserMediaWithCursor } from '../src/providers/fxtwitter.js';
import { fetchSyndicationStatusDetailed, fetchSyndicationTimeline } from '../src/providers/syndication.js';
import { fetchVxTwitterStatusDetailed } from '../src/providers/vxtwitter.js';

const username = String(process.argv[2] || 'NASA').trim().replace(/^@+/, '');

async function timed(label, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    return { label, ok: true, ms: Date.now() - t0, detail };
  } catch (err) {
    return {
      label,
      ok: false,
      ms: Date.now() - t0,
      detail: `${err?.errorCode || 'ERR'}: ${String(err?.message || err).slice(0, 120)}`,
    };
  }
}

async function main() {
  console.log(`Zero-Auth Provider Smoke Check for @${username}\n`);
  let sampleTweetId = null;

  const fxRes = await timed('fxtwitter (timeline)', async () => {
    const res = await fetchUserMediaWithCursor(username, { maxPages: 1, maxAttempts: 1, timeoutMs: 10000 });
    sampleTweetId = res.tweets[0]?.tweetId || null;
    return `${res.tweets.length} media tweets (sample=${sampleTweetId || 'none'})`;
  });

  const syndTlRes = await timed('syndication_tl', async () => {
    const res = await fetchSyndicationTimeline(username, { timeoutMs: 10000 });
    if (!sampleTweetId) sampleTweetId = res.tweets[0]?.tweetId || null;
    return `${res.tweets.length} media tweets`;
  });

  const results = [fxRes, syndTlRes];

  if (sampleTweetId) {
    results.push(
      await timed('fxtwitter (single)', async () => {
        const res = await fetchSingleStatusDetailed(username, sampleTweetId, { maxAttempts: 1, timeoutMs: 10000 });
        return `status=${res.status}`;
      }),
      await timed('vxtwitter (single)', async () => {
        const res = await fetchVxTwitterStatusDetailed(username, sampleTweetId, { timeoutMs: 10000 });
        return `status=${res.status}`;
      }),
      await timed('syndication_tweet', async () => {
        const res = await fetchSyndicationStatusDetailed(sampleTweetId, { username, timeoutMs: 10000 });
        return `status=${res.status}`;
      })
    );
  } else {
    console.log('No sample tweetId discovered; skipping single-tweet adapters.\n');
  }

  for (const r of results) {
    const badge = r.ok ? 'PASS' : 'FAIL';
    console.log(`[${badge}] ${r.label.padEnd(22)} ${String(r.ms).padStart(5)}ms  ${r.detail}`);
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nSummary: ${results.length - failed}/${results.length} passed`);
  if (failed === results.length) process.exitCode = 1;
}

main();
