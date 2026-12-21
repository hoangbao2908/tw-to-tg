# tw-to-tg — Cloudflare Worker

Standalone **24/7 free Cloudflare Worker** (ES modules + **Cloudflare D1** + interactive Telegram Bot commands) that monitors X (Twitter) accounts and archives original-quality photos, albums, MP4 videos, and GIFs to a Telegram Private Channel — **no X API, no login, no cookies**.

## Highlights
- Archives **photos (`?name=orig`), mixed photo+video albums (`sendMediaGroup`), MP4 videos, and GIFs**, plus optional uncompressed `SEND_AS_DOCUMENT` (`/doc on`) with correct extension & magic-bytes validation.
- Resilient delivery: **per-chat idempotency**, **retry queue + Dead-Letter Queue (DLQ)**, **Subrequest Budget Guard (40/50)**, **Exponential Backoff + Jitter**, **Circuit Breaker**, and **multi-upstream fallback (`FXTWITTER_BASE_URLS`)**.
- Hardened **fail-closed security**: `TRIGGER_KEY` & `ADMIN_USER_ID` required, `POST` + header-only auth (`?key=` disabled), constant-time comparison, SHA-256 webhook secret, and secret redaction across logs/errors.
- **Account lifecycle & observability**: tracks `x_user_id`, detects username renames, states (`active`/`paused`/`error`/`suspended`), resumable backfill (`/backfill @user [1-50]`), structured JSON logs (`/logs`, `GET /logs`), and **Admin Alert Digest** (3 critical events, 6h cooldown).

## Quick Setup & Deploy

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
```

1. Open `wrangler.toml` (git-ignored) and paste `database_id` under `[[d1_databases]]` (`binding = "STATE_DB"`). *(If upgrading from v0.1.0 KV, keep `STATE_KV` temporarily for automatic 1-time migration.)*
2. Apply the D1 migration:
   ```powershell
   npx wrangler d1 migrations apply STATE_DB --remote
   ```
3. Set **required** secrets:
   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TRIGGER_KEY
   npx wrangler secret put ADMIN_USER_ID
   ```
4. Deploy:
   ```powershell
   npx wrangler deploy
   ```
5. Register the Telegram webhook and bot menu **once** (via `POST` + header):
   ```powershell
   Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/setup-webhook" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
   ```

## Telegram Bot Commands

| Command | Description |
|---|---|
| `/list` | Show monitored X accounts, statuses, counts, errors, `/doc`, and `/language` |
| `/add @user1 [user2] [--force]` | Validate via FxTwitter (`x_user_id` dedup) and add account(s) |
| `/remove @user1 [user2]` | Stop monitoring account(s) |
| `/pause @user` / `/resume @user` | Pause or resume polling an account |
| `/account @user` | Inspect X User ID, aliases, errors, next poll time |
| `/listchat`, `/addchat <id>`, `/removechat <id>` | Manage recipient chats/channels (verified via `getChat`, max 5) |
| `/check [user]` | Trigger an immediate poll (protected by D1 poll lock) |
| `/backfill @user [1-50]` | Resumable backfill (also `/backfill status`, `resume`, `cancel`) |
| `/dlq`, `/retry <tweet_id\|all>` | View or requeue failed tweets from Dead-Letter Queue |
| `/logs [errors\|runs] [@user] [limit]` | Query recent poll runs and error logs |
| `/doc [on\|off]` | Toggle uncompressed original photo documents |
| `/language [en\|vi]` | Switch bot replies & caption language (`en` default, or `vi`) |
| `/backup` | Export D1 backup JSON (`version: 2`) to this chat |
| `/id` | Show your Telegram User ID & Chat ID (never hits D1) |

## HTTP Endpoints

All protected endpoints require `X-Trigger-Key` or `Authorization: Bearer`. Passing `?key=` returns `400 Bad Request`.

- `GET /health`
- `GET /status`
- `GET /logs?type=errors|runs&account=&code=&limit=20`
- `GET /export`
- `POST /run?backfill=0&dry_run=0`
- `POST /restore?dry_run=1`
- `POST /setup-webhook`
- `POST /webhook` (verified via `X-Telegram-Bot-Api-Secret-Token`, `Content-Type: application/json`, max 1 MB)

## Local Tests

```powershell
node --experimental-sqlite --test tests\worker.test.mjs
```
