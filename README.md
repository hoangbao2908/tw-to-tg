# tw-to-tg

**Zero-auth, 24/7 X (Twitter) to Telegram media archiver.** Automatically monitors selected X accounts and delivers **original-quality photos, multi-photo albums, MP4 videos, and GIFs** to your Telegram Private Channel — **no paid X API, no login, and no cookies required**.

---

## Highlights

`tw-to-tg` is built to make archiving X (Twitter) media into Telegram effortless, reliable, and free to run:

- **Zero-Auth & Zero-Cookie:** No paid X API keys, no burner accounts, and no session cookies at risk of suspension.
- **Full Media Support:** Archives **original-quality photos (`?name=orig`), multi-photo albums (`sendMediaGroup`), MP4 videos, and GIFs (`sendAnimation`)** — plus optional **`/doc on`** (`SEND_AS_DOCUMENT=true`) to also keep uncompressed original photo files via `sendDocument`.
- **Resilient Fetching:** Uses FxTwitter's `/2/profile/{username}/media` endpoint with automatic retries on transient `404`/`429`/`5xx` responses, `Cache-Control: no-cache` on retries, and optional RSS fallback (in the Python CLI).
- **100% Standalone 24/7 Serverless:** Runs free on **Cloudflare Workers + KV** (only 1 KV read + 1 KV write per cron cycle) with no external bot hosting SDK required.
- **ChatOps via Telegram Bot:** Add/remove accounts, trigger checks, backfill posts, toggle uncompressed documents, or switch languages directly in Telegram (`/add`, `/remove`, `/list`, `/check`, `/backfill`, `/doc`, `/language`).
- **Smart Telegram Limit Handling:** Automatically scales oversized preview photos (`width + height > 10000`, e.g., `8000×4501`) to `?name=large`, streams media by URL to stay within Worker memory limits, and sends **`▶️ Play full video`** cards for videos exceeding Telegram's bot limits.
- **Bilingual Captions & Dual Runtime:** Switch captions between English (default) and Vietnamese (`/language en|vi`), and choose between the **Cloudflare Worker** (`cloudflare_worker/`) or the **local Python CLI** (`python_cli/`) with JSON or SQLite storage.

---

## Architecture Overview

1. **Polling (every 5 minutes):** Because no X API keys or webhooks are used, the Cloudflare Worker Cron Trigger (`*/5 * * * *`) polls each monitored account.
2. **First-Run Baseline:** Adding a new account records its current timeline in KV without flooding your Telegram channel with old posts.
3. **Deduplication:** Tracks `(tweet_id, media_id)` pairs plus a `last_tweet_id` bookmark so overlapping runs or reposts never duplicate media, and failed/deferred items are never skipped.
4. **Zero-RAM URL Delivery (Worker):** Photos and small videos are passed by URL directly to Telegram's servers, keeping the Worker well within Cloudflare's Free tier (`128 MB` RAM / `10 ms` CPU).

---

## Project Structure

```text
tw-to-tg/
├── cloudflare_worker/           # Recommended: 24/7 free Cloudflare Worker + Telegram Bot commands
│   ├── src/
│   │   ├── index.js             # Cron trigger, /run, /status, /setup-webhook, /webhook
│   │   ├── bot.js               # Interactive Telegram commands (/add, /remove, /list, ...)
│   │   ├── fx.js                # FxTwitter /media client, 404/429 retry & profile lookup
│   │   ├── storage.js           # Cloudflare KV state, dynamic target list & settings
│   │   └── telegram.js          # Telegram Bot API delivery, i18n & rate-limit retries
│   ├── tests/worker.test.mjs    # Node built-in unit tests
│   ├── wrangler.toml.example    # Copy to wrangler.toml & set your Worker name + KV id
│   ├── package.json
│   └── README.md
├── python_cli/                  # Optional local Python CLI (JSON or SQLite)
│   ├── config.py
│   ├── fetcher.py
│   ├── models.py
│   ├── storage.py
│   ├── telegram_sender.py
│   └── main.py
├── tests/                       # pytest suite for Python CLI
├── data/.gitkeep
├── .env.example
├── LICENSE
├── pyproject.toml
├── requirements.txt
└── README.md
```

---

## 1. Create a Telegram Bot & Get `CHAT_ID`

1. Message **`@BotFather`** on Telegram → send `/newbot` → follow prompts → copy your **`TELEGRAM_BOT_TOKEN`** (`123456789:AAH...`).
2. Create a **Private Channel**.
3. Open **Channel Administrators → Add Admin** → add your bot with **Post Messages** permission.
4. Send any message in the Private Channel, then forward it to **`@userinfobot`** or **`@IDBot`** to get **`TELEGRAM_CHAT_ID`** (starts with `-100`).

---

## 2. Deploy on Cloudflare Workers (Recommended — Free 24/7)

Requires Node.js (no database server or container runtime needed).

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler kv namespace create STATE_KV
```

1. Open `cloudflare_worker/wrangler.toml` (git-ignored) and set your own Worker `name` (if desired) plus the returned KV `id` under `[[kv_namespaces]]`.
2. Set your secrets (stored encrypted on Cloudflare, never committed to Git):
   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TRIGGER_KEY
   # Optional (recommended): restrict bot commands to your Telegram User ID (send /id to the bot to get it)
   npx wrangler secret put ADMIN_USER_ID
   ```
3. Deploy:
   ```powershell
   npx wrangler deploy
   ```
4. Register the Telegram webhook and bot command menu **once** by opening:
   ```text
   https://<your-worker>.<subdomain>.workers.dev/setup-webhook?key=<TRIGGER_KEY>
   ```

### Interactive Telegram Bot Commands

Open a **direct chat with your bot** and send:

| Command | Description |
|---|---|
| `/list` | Show monitored X accounts, sent counts, last tweet ID, errors, `/doc`, and `/language` |
| `/add @user1 [user2]` | Add X account(s) directly to KV (validates syntax & looks up profile; no redeploy needed) |
| `/remove @user1 [user2]` | Stop monitoring account(s) |
| `/listchat` | List recipient chats & channels |
| `/addchat <chat_id>` | Add a recipient chat or channel (max 5 on Free tier) |
| `/removechat <chat_id>` | Remove a recipient chat or channel |
| `/check [user]` | Poll all accounts (or one account) immediately |
| `/backfill @user [1-5]` | Send the last `N` media posts (default `2`) |
| `/doc [on\|off]` | Toggle sending original uncompressed photo files (`sendDocument`) |
| `/language [en\|vi]` | Switch bot replies & caption language (`en` default, or `vi`) |
| `/id` | Show your Telegram User ID & Chat ID |
| `/help` | Show command reference |

### HTTP Endpoints

- `GET /health` — health check (`{"ok": true}`)
- `GET /status?key=<TRIGGER_KEY>` — KV state, effective account list, and settings
- `GET /run?backfill=0&dry_run=0&key=<TRIGGER_KEY>` — trigger a poll manually
- `GET /setup-webhook?key=<TRIGGER_KEY>` — register Telegram webhook & menu commands
- `POST /webhook` — receives Telegram Bot updates (verified via `X-Telegram-Bot-Api-Secret-Token`)

---

## 3. Alternative: Run Locally with Python CLI

Requires Python 3.11+ (only `httpx` and `python-dotenv`).

```powershell
pip install -r requirements.txt
Copy-Item .env.example .env
# Edit .env: set TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TARGET_ACCOUNTS
```

```powershell
# Read-only dry run (no Telegram token needed, does not write state)
python -m python_cli --once --dry-run --account NASA --backfill 2

# Single real poll (first run records baseline without sending old tweets)
python -m python_cli --once

# Backfill last 3 media tweets per account
python -m python_cli --once --backfill 3

# Continuous loop using POLL_INTERVAL_SECONDS (default 300s)
python -m python_cli
```

---

## Technical Limits & Automatic Fallbacks

| Scenario | Behavior |
|---|---|
| Photo `width + height > 10000` or aspect ratio > `20:1` | Preview uses `?name=large`; original `?name=orig` is still sent when `/doc on` (`SEND_AS_DOCUMENT=true`) is enabled. |
| Video `> 19 MB` (Worker) / `> 48 MB` (Python) | Sends thumbnail + inline **`▶️ Play full video`** button linking straight to the source MP4 (`video.twimg.com`). |
| Telegram HTTP `429` | Reads `parameters.retry_after` and retries automatically. |
| FxTwitter transient `404` / `5xx` | Retries up to 3 times with `Cache-Control: no-cache`; Python CLI also supports `FALLBACK_RSS_TEMPLATES`. |
| FxTwitter `/statuses` HTTP `500` | Defaults to `/media`; falls back to `/media` automatically when `INCLUDE_REPOSTS=true`. |

---

## Running Tests

```powershell
# Cloudflare Worker tests (Node built-in test runner, no npm install needed)
cd cloudflare_worker
node --test tests\worker.test.mjs

# Python CLI tests
cd ..
python -m pytest -v
```

## Inspiration & Special Thanks

Special thanks to the open-source projects that inspired and power parts of this workflow:

- [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) — for the Cloudflare Worker cron + KV pattern, no-auth timeline polling ideas, and the inline **▶️ Play** card fallback for oversized videos.
- [`FxEmbed / FixTweet`](https://github.com/FxEmbed/FxEmbed) (`api.fxtwitter.com`) — for providing the free, no-auth public API that makes fetching X media metadata possible without API keys.

## Disclaimer

- **Independent Project:** `tw-to-tg` is an independent open-source tool and is not affiliated with, endorsed by, or associated with X Corp. (Twitter), Telegram, or FxEmbed/FxTwitter.
- **Responsible Use & Copyright:** Intended for personal media archiving and educational purposes only. Users are solely responsible for complying with X's Terms of Service, Telegram's Terms of Service, and all applicable copyright and privacy laws when archiving or redistributing media.
- **Third-Party Availability:** This project relies on public third-party endpoints (such as `api.fxtwitter.com`) that may change, rate-limit, or experience downtime without notice.

## License

Released under the [MIT License](LICENSE).
