# tw-to-tg — Cloudflare Worker

Standalone **24/7 free Cloudflare Worker** (ES modules + Cloudflare KV + interactive Telegram Bot commands) that monitors X (Twitter) accounts and archives original-quality photos, albums, MP4 videos, and GIFs to a Telegram Private Channel — **no X API, no login, no cookies**.

## Highlights
- Archives **photos (`?name=orig`), multi-photo albums (`sendMediaGroup`), MP4 videos, and GIFs**, plus optional uncompressed `SEND_AS_DOCUMENT` (`/doc on`).
- Uses FxTwitter's **`/2/profile/{username}/media`** endpoint with transient `404`/`429`/`5xx` retries and `Cache-Control: no-cache`.
- Runs **100% standalone** on Cloudflare Workers + KV without external hosting SDKs.
- Supports **interactive Telegram bot commands** (`/add`, `/remove`, `/list`, `/check`, `/backfill`, `/doc`, `/language`, `/id`) without editing config or redeploying.

*Inspired by [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) and powered by [`FxEmbed`](https://github.com/FxEmbed/FxEmbed).*

## Quick Setup & Deploy

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler kv namespace create STATE_KV
```

1. Open [wrangler.toml](wrangler.toml) (git-ignored) and set your own Worker `name` (if desired) plus the KV namespace `id` under `[[kv_namespaces]]`.
2. Set secrets:
   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TRIGGER_KEY
   # Optional (recommended): lock bot commands to your Telegram User ID (get it via /id)
   npx wrangler secret put ADMIN_USER_ID
   ```
3. Deploy:
   ```powershell
   npx wrangler deploy
   ```
4. Register the Telegram webhook and bot menu **once**:
   ```text
   https://<your-worker>.<subdomain>.workers.dev/setup-webhook?key=<TRIGGER_KEY>
   ```

## Telegram Bot Commands

Send commands directly in a private chat with your bot:

- `/list` — show tracked accounts, sent counts, last tweet ID, errors, `/doc`, and `/language`
- `/add @user1 [user2]` — add X account(s) directly to KV
- `/remove @user1 [user2]` — remove account(s) from KV
- `/listchat` — list recipient chats & channels
- `/addchat <chat_id>` — add a recipient chat or channel (max 5)
- `/removechat <chat_id>` — remove a recipient chat or channel
- `/check [user]` — trigger an immediate poll
- `/backfill @user [1-5]` — send the last N media posts (default `2`)
- `/doc [on|off]` — toggle uncompressed original photo documents
- `/language [en|vi]` — set bot replies & caption language (`en` default, or `vi`)
- `/id` — print your Telegram User ID & Chat ID
- `/help` — show help

## HTTP Endpoints

- `GET /health`
- `GET /status?key=<TRIGGER_KEY>`
- `GET /run?backfill=0&dry_run=0&key=<TRIGGER_KEY>`
- `GET /setup-webhook?key=<TRIGGER_KEY>`
- `POST /webhook` (Telegram Bot updates; validated via `X-Telegram-Bot-Api-Secret-Token` derived from `TRIGGER_KEY`/`WEBHOOK_SECRET`)

## Local Tests

```powershell
node --test tests\worker.test.mjs
```
