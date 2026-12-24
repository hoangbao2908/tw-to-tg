# tw-to-tg — Cloudflare Worker

Standalone **24/7 free Cloudflare Worker** (ES modules + **Cloudflare D1** + interactive Telegram Bot commands) that monitors X (Twitter) accounts and archives original-quality photos, mixed photo+video albums, MP4 videos, and GIFs to a Telegram Private Channel — **no X API, no login, no cookies**.

## Highlights
- Archives **photos (`?name=orig`), mixed albums (`sendMediaGroup` with per-item fallback), MP4 videos up to 40 MB via Streaming Multipart (`FixedLengthStream`, configurable up to 45 MB), and GIFs**, plus signed **`⬇️ Download MP4` / `⬇️ Download HD` (`GET /dl`)** buttons for oversized videos and optional uncompressed `SEND_AS_DOCUMENT` (`/doc on`).
- Adjustable **Polling Scheduler** (`/poll`, Global + Fixed isolated modes, auto-staggering, Zero-Write Idle Tick Fast Path, and CF Free Tier Resource Calculator).
- Resilient delivery: **per-chat idempotency**, **retry queue + Dead-Letter Queue (DLQ)**, **Subrequest Budget Guard (`40/50`)**, **Exponential Backoff + Jitter**, **per-provider Circuit Breakers**, and multi-provider zero-auth fallback (`FxTwitter` → mirrors → `VxTwitter` / `X Syndication` → optional RSS).
- Persists state in **Cloudflare D1 Free Tier** (`STATE_DB`, 11 tables) with atomic poll locking and JSON backup/restore.
- Hardened **fail-closed security**: `TRIGGER_KEY` & `ADMIN_USER_ID` required, `POST` + header-only auth (`?key=` disabled), constant-time comparison, SHA-256 webhook secret, and automatic secret redaction in logs/errors.
- Account lifecycle & observability: tracks `x_user_id`, detects username renames, states (`active`/`paused`/`error`/`protected`/`suspended`), resumable backfill (`/backfill @user [1-50]`), structured JSON logs (`/logs`, `GET /logs`), and **Admin Alert Digest** (3 critical events, 6h cooldown).

*Inspired by [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) and powered by [`FxEmbed`](https://github.com/FxEmbed/FxEmbed).*

---

## Quick Setup & Deploy

### 1. Create D1 Database & Configure `wrangler.toml`

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
```

1. Open [wrangler.toml](wrangler.toml) (git-ignored) and paste the returned `database_id` under `[[d1_databases]]` (`binding = "STATE_DB"`).
2. Initialize the D1 schema (pick **one** method; do **not** mix both on the same database):
   ```powershell
   # Method A (CLI & upgrades): apply migrations in order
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

## Telegram Bot Commands

Send commands directly in a **private chat** with your bot (restricted to `ADMIN_USER_ID`):

- `/list` — show monitored accounts (`🟢` active, `⏸` paused, `⚠️` error, `🔒` protected, `🚫` suspended), sent counts, channel routing counts, last tweet ID, errors, `/doc`, and `/language`
- `/route` (aliases: `/channels`, `/listchat`) — open the **Inline Keyboard** menu to choose which X accounts each recipient chat receives (`All` / `Custom` / `Muted`)
- `/filter @user [media|reposts|quotes|allow|block|reset]` — configure per-account media & keyword filters
- `/poll [set <iv>|@user fixed <iv>|@user global|budget|stats]` — adjust Global/Fixed polling intervals, simulate CF Free Tier budget, and view poll stats
- `/video [mode best|eco|off|max 20-45]` — configure streaming video upload (up to 45 MB) & inspect `/dl` download button status
- `/grab <x_status_url>` — archive a single X post immediately (or paste an X status URL in private chat)
- `/sensitive [@user] [off|on|skip|inherit]` — toggle NSFW spoiler blur / skip (default: `off`)
- `/providers` — show health/circuit breaker state of all zero-auth fallback providers
- `/add @user1 [user2] [--force]` — validate via FxTwitter (`x_user_id` dedup) and add account(s) to D1
- `/remove @user1 [user2]` — stop monitoring account(s)
- `/pause @user` / `/resume @user` — pause or resume polling an account
- `/account @user` — inspect X User ID, aliases, poll mode, error counts, subscribed channels, and next schedule
- `/addchat <chat_id> [thread_id] [topic_name]` — verify bot access via `getChat` and add a recipient chat, channel, or Forum Topic (max `MAX_RECIPIENTS`, default `10`)
- `/removechat <chat_id>` — remove a recipient chat or channel
- `/check [user]` — trigger an immediate fast interactive poll (in-place status update, 20s soft time guard, D1 poll lock)
- `/backfill @user [1-50]` — backfill `N` media posts (`N > 5` runs as resumable job across cron runs; also `/backfill status`, `resume`, `cancel`)
- `/dlq` — view tweets in the Dead-Letter Queue
- `/retry <tweet_id|all>` — requeue failed tweet(s) from DLQ into `retry_queue`
- `/logs [errors|runs] [@user] [limit]` — query recent poll runs or error logs
- `/doc [on|off]` — toggle uncompressed original photo documents
- `/language [en|vi]` — set bot replies & caption language (`en` default, or `vi`)
- `/backup` — export a JSON backup (`version: 2`) of D1 state to this chat
- `/id` — print your Telegram User ID & Chat ID (never hits D1)
- `/help` — show help

---

## HTTP Endpoints

All protected endpoints require `X-Trigger-Key: <TRIGGER_KEY>` or `Authorization: Bearer <TRIGGER_KEY>`. Passing `?key=` in the URL is disabled and returns `400 Bad Request`.

- `GET /health`
- `GET /dl?t=...&sig=...` (signed HMAC zero-RAM streaming MP4 download proxy with `Range` support)
- `GET /status`
- `GET /logs?type=errors|runs&account=&code=&limit=20`
- `GET /export` — download JSON backup (`version: 2`)
- `POST /run?backfill=0&dry_run=0`
- `POST /restore?dry_run=1` — validate (`dry_run=1`) or restore a JSON backup
- `POST /setup-webhook`
- `POST /webhook` (Telegram Bot updates; validated via `X-Telegram-Bot-Api-Secret-Token`, `Content-Type: application/json`, max 1 MB)

---

## Local Tests & Local Dev

```powershell
# Unit & failure-injection tests (Node 22+ built-in SQLite)
node --experimental-sqlite --test tests\worker.test.mjs

# Local D1 migration + dev server
npx wrangler d1 migrations apply STATE_DB --local
npx wrangler dev --port 8787 --local
```

---

## Disclaimer

- **Independent Project:** `tw-to-tg` is an independent open-source tool and is not affiliated with, endorsed by, or associated with X Corp. (Twitter), Telegram, or FxEmbed/FxTwitter.
- **Responsible Use & Copyright:** Intended for personal media archiving and educational purposes only. Users are solely responsible for complying with X's Terms of Service, Telegram's Terms of Service, and all applicable copyright and privacy laws when archiving or redistributing media.
- **Third-Party Availability:** This project relies on public third-party endpoints (such as `api.fxtwitter.com`) that may change, rate-limit, or experience downtime without notice.
