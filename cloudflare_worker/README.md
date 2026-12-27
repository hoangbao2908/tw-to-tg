# tw-to-tg — Cloudflare Worker (`v1.2.1`)

Standalone **ES modules Cloudflare Worker + Cloudflare D1** package powering `tw-to-tg`: monitors X (Twitter) accounts without API keys, login, or cookies and archives original-quality photos, mixed albums, GIFs, MP4 videos (up to 45 MB streaming upload + signed `/dl` `v=2` links), and optional text/voice/X Space posts (OFF by default) to Telegram channels and Forum Topics with **per-chat media routing (`/chatmedia`), atomic D1 batching & poll locks, `src/utils/` & `src/storage/` modular repositories, Adaptive Polling, Pending Hydration Queue, and `npm run bench:report`**.

> For the full feature overview, all 26 Telegram Bot commands & aliases, 30 `[vars]` configuration variables, and technical limits, see the root [README.md](../README.md). For security reporting and scope, see [SECURITY.md](../SECURITY.md).

---

## Quick Deploy

### 1. Create D1 Database & Configure `wrangler.toml`

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
```

1. Paste the returned `database_id` into `wrangler.toml` (git-ignored) under `[[d1_databases]]` (`binding = "STATE_DB"`).
2. Initialize the 14-table D1 schema (choose **one** method; do **not** mix both on the same database):
   ```powershell
   # Method A (Recommended for CLI & upgrades): apply migrations 0001-0007 in order
   npx wrangler d1 migrations apply STATE_DB --remote

   # Method B (Fresh install with 1 file, or paste schema.sql into Cloudflare D1 Console)
   npx wrangler d1 execute STATE_DB --remote --file=schema.sql
   ```

### 2. Set Required Secrets

```powershell
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put TRIGGER_KEY
npx wrangler secret put ADMIN_USER_ID   # Personal Telegram User ID (from @userinfobot or /id)
# Optional: override SHA-256 webhook secret derived from TRIGGER_KEY
# npx wrangler secret put WEBHOOK_SECRET
```

### 3. Deploy & Register Telegram Webhook

```powershell
npx wrangler deploy
Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/setup-webhook" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/status" -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
```

---

## HTTP Endpoints

All protected endpoints require `X-Trigger-Key: <TRIGGER_KEY>` or `Authorization: Bearer <TRIGGER_KEY>`. Passing `?key=` in the URL is disabled and returns `400 Bad Request`.

- `GET /health` — public health check
- `GET | HEAD /dl?t=...&u=...&m=...&p=...&fn=...&exp=...&v=2&sig=...` — signed HMAC-SHA256 `v=2` (binds filename `fn`; legacy `v=1` fallback until `v1.3.0`) zero-RAM streaming MP4 download proxy (`Range` support, manual redirect host allowlist `https://video.twimg.com`, edge positive/negative cache with `dryRun: true`)
- `GET /status` — D1 state, polling budget, video config, provider circuits + metrics, pending hydration/retry/DLQ/backfill counts
- `GET /logs?type=errors|runs&account=&code=&limit=20` — query structured poll runs or error history
- `GET /probe?user=<handle>` — diagnose live profile lookup (`lookupProfileDetailed`) directly from the Worker edge
- `GET /export` *(optional `?full=1` or `?table=<name>&limit=1000&cursor=0`)* — download compact JSON backup (`version: 2`) or paginated table export
- `POST /run?backfill=0&dry_run=0` — trigger a manual poll
- `POST /restore?dry_run=1` — validate (`dry_run=1`) or restore a JSON backup (`<= 10 MB`; acquires poll lock, `409` on conflict)
- `POST /setup-webhook` — register Telegram webhook & menu commands
- `POST /webhook` — Telegram Bot updates (`X-Telegram-Bot-Api-Secret-Token`, `application/json`, `<= 1 MB`)

---

## Local Development & Tests

```powershell
# Unit, schema parity, atomicity & modular architecture tests (Node 22+ built-in SQLite)
npm test

# Generate a redacted Markdown benchmark report from exported metrics JSON (or --remote)
npm run bench:report -- --file ./metrics.json

# Optional manual live check against public zero-auth providers (NOT run in CI)
npm run smoke:providers

# Apply migrations locally & start dev server (create .dev.vars with test secrets first)
npx wrangler d1 migrations apply STATE_DB --local
npx wrangler dev --port 8787 --local
```

---

## Inspiration & License

Inspired by [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) and powered by [`FxEmbed`](https://github.com/FxEmbed/FxEmbed) and [`BetterTwitFix / VxTwitter`](https://github.com/dylanpdx/BetterTwitFix).

Released under the [MIT License](../LICENSE).
