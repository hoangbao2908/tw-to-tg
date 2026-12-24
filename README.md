# tw-to-tg

**Zero-auth, 24/7 X (Twitter) to Telegram media archiver.** Automatically monitors selected X accounts and delivers **original-quality photos, multi-photo/mixed albums, MP4 videos, and GIFs** to your Telegram Private Channel — **no paid X API, no login, and no cookies required**.

---

## Highlights

`tw-to-tg` (`v0.9.0`) is built to make archiving X (Twitter) media into Telegram effortless, reliable, secure, and free to run 24/7:

- **Zero-Auth & Zero-Cookie:** No paid X API keys, no burner accounts, and no session cookies at risk of suspension.
- **Full Media Support & Hardening:** Archives **original-quality photos (`?name=orig`), mixed photo+video albums (`sendMediaGroup` with per-item fallback), MP4 videos up to 40 MB via zero-buffer Streaming Multipart (`FixedLengthStream`, configurable up to 45 MB), and GIFs (`sendAnimation`)** — plus signed **`⬇️ Download MP4` / `⬇️ Download HD` (`GET /dl`)** buttons for oversized videos, and optional **`/doc on`** (`SEND_AS_DOCUMENT=true`) for uncompressed photos.
- **Adjustable Polling & CF Free Tier Calculator:** Control Global or per-account Fixed intervals right from Telegram (**`/poll`**, `/poll set`, `/poll @user fixed|global`, `/poll budget`, `/poll stats`) with **auto-staggering**, **Zero-Write Idle Tick Fast Path**, and live Free Tier quota estimation.
- **Resilient Fetching & Multi-Provider Zero-Auth Fallbacks:** Splits fetching into **Pipeline A (Timeline Discovery: `FxTwitter` → optional `FXEMBED_MIRROR_URLS` → built-in `X Syndication Timeline` → optional `RSS_FALLBACK_URL_TEMPLATES`)** and **Pipeline B (Single-Tweet Hydration: `FxTwitter` → built-in `api.vxtwitter.com` → built-in `cdn.syndication.twimg.com`)**, with **per-provider Circuit Breakers**, Exponential Backoff + Jitter, `Cache-Control: no-cache`, and `id:{x_user_id}` rename recovery.
- **On-Demand & Smart Filtering:** Archive individual posts with **`/grab <url>`** (or paste an X link in private chat), control NSFW spoiler/skip via **`/sensitive [@user] [off|on|skip|inherit]`**, route into **Telegram Forum Topics (`message_thread_id`)**, and configure per-account filters via **`/filter`**.
- **100% Standalone 24/7 Serverless (Cloudflare Workers + D1):** Runs free on **Cloudflare Workers + Cloudflare D1** (`5M reads/day`, `100k writes/day`), with atomic poll locks and JSON backup/restore.
- **Data-Loss Prevention & DLQ:** Tracks delivery **per recipient chat**, queues temporary failures in `retry_queue`, moves poison-pill tweets after max retries to `dead_letter` (DLQ) without blocking newer posts, and guards Cloudflare Free Tier's `50` subrequests/invocation limit (`SubrequestBudget`).
- **Hardened Security (Fail-Closed):** Requires `TRIGGER_KEY` and `ADMIN_USER_ID`, disables `?key=` query strings, enforces `POST` + header auth (`X-Trigger-Key` / `Authorization: Bearer`), uses constant-time comparison, SHA-256 webhook secrets, and automatic secret redaction across logs and error messages.
- **Full ChatOps & Observability:** Manage accounts (`/add`, `/remove`, `/pause`, `/resume`, `/account`, `/list`), recipient chats & **Inline Keyboard per-chat routing** (`/route`, `/listchat`, `/addchat`, `/removechat`), resumable backfill (`/backfill @user [1-50]`), DLQ (`/dlq`, `/retry`), structured logs (`/logs`), backups (`/backup`), and bilingual captions (`/language en|vi`), plus **Admin Alert Digest** (6h cooldown) for critical events.

---

## Architecture Overview

1. **Scheduled Polling (every 5 minutes):** The Cloudflare Worker Cron Trigger (`*/5 * * * *`) acquires an atomic D1 lease lock (`poll_locks`), processes due retries in `retry_queue`, polls active monitored accounts (skipping `paused` or error-cooldown accounts), and advances any active `backfill_jobs` within the subrequest budget.
2. **First-Run Baseline:** Adding or polling a new account for the first time records its current timeline in D1 without flooding your Telegram channel with old posts.
3. **Per-Chat Deduplication & DLQ:** Tracks `(tweet_id, media_id, chat_id)` in `sent_media`. If one recipient chat fails while another succeeds, only the failed chat is retried — never duplicating to chats that already received the post. Persistent failures move to `dead_letter` so newer tweets are never blocked.
4. **Zero-RAM URL Delivery + Automatic FormData Fallback:** Photos and small videos are passed by URL directly to Telegram's servers (0 bytes in Worker RAM). If Telegram rejects a URL (e.g., photos exceeding Telegram's `5 MB` URL-fetch cap), the Worker automatically downloads, validates magic bytes, and uploads via `FormData` (up to `10 MB` for photos / `45 MB` for documents) or sends a **`▶️ Play full video`** link card.

---

## Project Structure

```text
tw-to-tg/
├── .github/workflows/
│   └── test.yml                  # GitHub Actions CI (Node 22 + D1 SQLite tests)
├── cloudflare_worker/
│   ├── migrations/
│   │   ├── 0001_init.sql         # Cloudflare D1 SQLite schema (11 tables)
│   │   └── 0002_topics_and_filters.sql # Forum Topics, /sensitive, and per-account filters
│   ├── src/
│   │   ├── providers/
│   │   │   ├── contract.js       # NormalizedTweet schema, photo URL & video candidate helpers
│   │   │   ├── fxtwitter.js      # FxTwitter v2 + FxEmbed mirrors (+ id:{x_user_id} recovery)
│   │   │   ├── vxtwitter.js      # VxTwitter single-tweet hydration adapter
│   │   │   ├── syndication.js    # Zero-auth X Syndication CDN + __NEXT_DATA__ timeline
│   │   │   ├── rss.js            # Optional RSS/Atom fallback reader
│   │   │   └── index.js          # Multi-provider router & per-provider circuit breakers
│   │   ├── index.js              # Cron trigger, retry/backfill orchestration & HTTP endpoints
│   │   ├── bot.js                # Interactive Telegram Bot commands (EN/VI)
│   │   ├── fx.js                 # Backward-compatible re-export shim
│   │   ├── storage.js            # Cloudflare D1 storage, locks, DLQ, backfill jobs & backups
│   │   ├── telegram.js           # Telegram Bot API delivery, file_id reuse, spoiler & FormData
│   │   ├── retry.js              # ErrorCodes, backoff+jitter, timeout & SubrequestBudget
│   │   ├── logger.js             # Structured JSON logger & Admin Alert Digest (3 critical events)
│   │   └── security.js           # Fail-closed auth, timingSafeEqual & secret redaction
│   ├── tests/worker.test.mjs     # Unit & failure-injection tests (node:sqlite)
│   ├── wrangler.toml.example     # Copy to wrangler.toml & set your D1 database_id
│   ├── package.json
│   └── README.md
├── LICENSE
└── README.md
```

---

## 1. Create a Telegram Bot, Channel `CHAT_ID`, and `ADMIN_USER_ID`

1. **Get `TELEGRAM_BOT_TOKEN`:**
   - Message **`@BotFather`** on Telegram → send `/newbot` → follow prompts → copy the Bot Token (`123456789:AAH...`).
2. **Create a Private Channel & get `TELEGRAM_CHAT_ID`:**
   - Create a **Private Channel** on Telegram.
   - Open **Channel Administrators → Add Admin** → add your bot with **Post Messages** permission.
   - Send any message in the channel, then forward it to **`@userinfobot`** or **`@IDBot`** to get **`TELEGRAM_CHAT_ID`** (a negative number starting with `-100...`).
3. **Get your personal `ADMIN_USER_ID`:**
   - Message **`@userinfobot`** or **`@IDBot`** directly (not from a channel) to get your **personal Telegram User ID** (a positive integer, e.g., `123456789`).
   - *(Alternatively, after deploying the Worker, open a private chat with your bot and send `/id` — `/id` works before `ADMIN_USER_ID` is set.)*
4. **Generate a strong `TRIGGER_KEY`:**
   - Create any random secret string (e.g., 24+ characters). In PowerShell:
     ```powershell
     -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
     ```

---

## 2. Deploy on Cloudflare Workers + D1 (Free 24/7)

Requires **Node.js 22+** (no external server or container runtime needed).

### Step 1: Configure `wrangler.toml` and create Cloudflare D1

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
```

1. The `wrangler d1 create` command prints a `database_id` (a UUID like `93706d02-...`).
2. Open `cloudflare_worker/wrangler.toml` (git-ignored) and paste that `database_id` under `[[d1_databases]]` (`binding = "STATE_DB"`).

### Step 2: Apply D1 database schema

Choose **one** method (do **not** mix both on the same database):

```powershell
# Method A (Recommended for CLI & upgrades): apply versioned migrations in order
npx wrangler d1 migrations apply STATE_DB --remote

# Method B (Fresh install with a single file, or paste schema.sql into Cloudflare D1 Console)
npx wrangler d1 execute STATE_DB --remote --file=schema.sql
```

### Step 3: Set required Cloudflare Secrets

Secrets are stored encrypted on Cloudflare (never committed to Git):

```powershell
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put TRIGGER_KEY
npx wrangler secret put ADMIN_USER_ID
# Optional: override the SHA-256 webhook secret derived from TRIGGER_KEY
# npx wrangler secret put WEBHOOK_SECRET
```

### Step 4: Deploy & register Telegram Webhook

```powershell
npx wrangler deploy
```

Register the webhook and bot command menu **once** using `POST` and the `X-Trigger-Key` header (do **not** pass `?key=` in the URL — query-string keys are blocked for security):

```powershell
Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/setup-webhook" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
```

Verify deployment:

```powershell
Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/status" -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
```

---

## 3. Configuration (`[vars]` in `wrangler.toml`)

| Variable | Default | Description |
|---|---|---|
| `TARGET_ACCOUNTS` | `"NASA,SpaceX"` | Initial X accounts (before dynamic `/add` / `/remove` management in D1) |
| `MEDIA_TYPES` | `"photo,video,gif"` | Comma-separated media types to archive |
| `SEND_AS_DOCUMENT` | `"false"` | Also send uncompressed original photo files via `sendDocument` (`/doc on\|off`) |
| `BOT_LANGUAGE` | `"en"` | Bot reply & caption language (`en` or `vi`, switchable via `/language`) |
| `INCLUDE_REPOSTS` | `"false"` | Try `/statuses` first to include reposts before falling back to `/media` |
| `MAX_PAGES_PER_POLL` | `"1"` | Initial timeline pages per poll (auto-expands up to `3` if bookmark is older) |
| `MAX_TWEETS_PER_RUN` | `"5"` | Max new tweets delivered per account per run |
| `MAX_SUBREQUESTS_PER_RUN` | `"40"` | Safety guard below Cloudflare Free Tier's `50` subrequests/invocation limit |
| `MAX_BACKFILL_COUNT` | `"50"` | Upper limit for `/backfill @user [1-50]` |
| `SEND_DELAY_MS` | `"1200"` | Minimum pacing delay (ms) between Telegram sends to avoid rate limits |
| `ENABLE_ADMIN_ALERTS` | `"true"` | Send 6h-cooldown admin alerts for account blocks/3×404, DLQ moves, and `TG_401`/`DB_WRITE_FAIL` |
| `FXTWITTER_BASE_URL` | `"https://api.fxtwitter.com"` | Primary FxTwitter API endpoint |
| `FXEMBED_MIRROR_URLS` | `""` | Optional comma-separated **FxTwitter-v2-compatible** mirror endpoints (do **not** put `api.vxtwitter.com` here — it is built in for Pipeline B automatically) |
| `ENABLE_VXTWITTER_FALLBACK` | `"true"` | Built-in zero-auth single-tweet fallback (`api.vxtwitter.com`) |
| `ENABLE_SYNDICATION_FALLBACK` | `"true"` | Built-in zero-auth X Syndication fallback (single-tweet CDN + Tier 3 emergency timeline) |
| `RSS_FALLBACK_URL_TEMPLATES` | `""` | Optional comma-separated RSS/Atom feed templates containing `{username}` |
| `SENSITIVE_MODE` | `"off"` | Default NSFW handling: `off` (normal), `on` (Telegram spoiler blur), or `skip` |
| `MAX_RECIPIENTS` | `"10"` | Maximum recipient chats/topics (1–25) |
| `INCLUDE_QUOTE_MEDIA` | `"false"` | Also extract media attached to quoted tweets |
| `INCLUDE_ALT_TEXT` | `"false"` | Include concise image `ALT` text inside captions |
| `CRON_TICK_MINUTES` | `"5"` | Matches `crons = ["*/5 * * * *"]` (set `"1"` if using `*/1 * * * *`) |
| `GLOBAL_POLL_INTERVAL_SEC` | `"300"` | Default Global polling interval (60–86400s, adjustable via `/poll set`) |
| `VIDEO_UPLOAD_MODE` | `"best"` | Video strategy: `best` (stream up to 40 MB), `eco` (prefer <= 19 MB URL first), or `off` |
| `MAX_VIDEO_UPLOAD_MB` | `"40"` | Streaming upload cap (20–45 MB; `api.telegram.org` hard cap is 50 MB) |
| `MAX_LARGE_VIDEO_UPLOADS_PER_RUN` | `"1"` | Max 19–45 MB videos streamed per cron run (1–2; extra videos defer safely) |
| `DOWNLOAD_LINK_TTL_DAYS` | `"7"` | Signed `/dl` download link lifetime (1–30 days) |
| `WORKER_PUBLIC_URL` | `""` | Optional override; auto-saved when running `POST /setup-webhook` |
| `TELEGRAM_API_BASE_URL` | `""` | Optional self-hosted Telegram Bot API server base URL (empty = `api.telegram.org`) |

---

## 4. Interactive Telegram Bot Commands

Open a **direct private chat with your bot** (only User IDs listed in `ADMIN_USER_ID` can run management commands):

| Command | Description |
|---|---|
| `/list` | Show monitored accounts (`🟢` active, `⏸` paused, `⚠️` error, `🔒` protected, `🚫` suspended), sent counts, errors, `/doc`, `/language` |
| `/add @user1 [user2] [--force]` | Validate profile via FxTwitter (deduped by both username & X User ID) and add to D1 |
| `/remove @user1 [user2]` | Stop monitoring account(s) |
| `/pause @user` / `/resume @user` | Pause or resume polling an account without losing its bookmark or history |
| `/account @user` | Inspect X User ID, username aliases, error counts, next retry time, and last error |
| `/listchat` | Open recipient chats & **Inline Keyboard routing menu** (alias of `/route`) |
| `/route` | Select which X accounts each chat receives via **Inline Keyboard** (`All` / `Custom` / `Muted`, 8/page) |
| `/addchat <chat_id> [thread_id] [topic_name]` | Verify bot access via `getChat` and add a recipient chat, channel, or Forum Topic |
| `/removechat <chat_id>` | Remove a recipient chat, channel, or topic target |
| `/grab <x_status_url>` | Archive a single X post immediately (or paste an X status URL in private chat) |
| `/poll [set <iv>\|@user fixed <iv>\|@user global\|budget\|stats]` | Configure Global/Fixed polling intervals, simulate CF Free Tier budget, and inspect poll stats |
| `/video [mode best\|eco\|off\|max 20-45]` | Configure 3-tier video streaming upload & inspect `/dl` download button status |
| `/sensitive [@user] [off\|on\|skip\|inherit]` | Toggle NSFW spoiler blur / skip globally or per account (default: `off`) |
| `/filter @user [media\|reposts\|quotes\|allow\|block\|reset]` | Configure per-account media & keyword filters |
| `/providers` | Inspect health/circuit breaker state of all zero-auth fallback providers |
| `/check [user]` | Poll immediately in fast interactive mode (`1` attempt/provider, 20s soft time guard, edits status message in place with elapsed time) |
| `/backfill @user [1-50]` | Backfill up to `N` media posts; `N > 5` runs as a resumable cron job |
| `/backfill status\|resume\|cancel` | Inspect, resume, or cancel resumable backfill jobs |
| `/dlq` | List tweets in the Dead-Letter Queue |
| `/retry <tweet_id\|all>` | Move failed tweet(s) from DLQ back into `retry_queue` |
| `/logs [errors\|runs] [@user] [limit]` | Query recent poll runs or error logs with Error Codes |
| `/doc [on\|off]` | Toggle sending original uncompressed photo files (`sendDocument`) |
| `/language [en\|vi]` | Switch bot replies & caption language (`en` default, or `vi`) |
| `/backup` | Export a JSON backup (`version: 2`) of D1 state directly to your chat |
| `/id` | Show your Telegram User ID & Chat ID (never hits D1) |
| `/help` | Show command reference |

> **Tip:** Forward any post from a Telegram Channel to your bot in private chat to add it with one tap (**`➕ Add this chat`**) and jump straight to selecting its X accounts (**`⚙️ Select accounts`**).

---

## 5. HTTP Endpoints & Security

All protected endpoints use **fail-closed authentication**: if `TRIGGER_KEY` is missing, they return `503`. Credentials must be passed via the **`X-Trigger-Key`** or **`Authorization: Bearer <key>`** header — passing `?key=` in the URL is disabled and returns **`400 Bad Request`**.

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /health` | Public | Health check (`{"ok": true}`) |
| `GET /dl?t=...&sig=...` | Signed HMAC | Zero-RAM streaming MP4 download proxy (`Content-Disposition: attachment`, `Range` support, strict `video.twimg.com` allowlist) |
| `GET /status` | Header | D1 state, accounts, recipients, circuit breaker state, retry/DLQ/backfill counts |
| `GET /logs?type=errors\|runs&account=&code=&limit=20` | Header | Query structured poll runs or error history |
| `GET /export` | Header | Download D1 state backup JSON (`version: 2`) |
| `POST /run?backfill=0&dry_run=0` | Header | Trigger a poll manually (`GET /run` returns `405`) |
| `POST /restore?dry_run=1` | Header | Validate (`dry_run=1`) or restore a `version: 2` JSON backup (`GET` returns `405`) |
| `POST /setup-webhook` | Header | Register Telegram webhook (SHA-256 secret) & menu commands (`GET` returns `405`) |
| `POST /webhook` | Telegram Secret Header | Receives Telegram Bot updates (`X-Telegram-Bot-Api-Secret-Token`, JSON `<= 1 MB`) |

---

## 6. Technical Limits, Reliability & Automatic Fallbacks

| Scenario | Behavior |
|---|---|
| Photo `width + height > 10000` or aspect ratio > `20:1` | Preview uses `?name=large`; original `?name=orig` is still sent when `/doc on` (`SEND_AS_DOCUMENT=true`) is enabled. |
| Telegram rejects photo URL (`> 5 MB` URL-fetch limit) | Automatically downloads binary, checks magic bytes (JPEG/PNG/WEBP/GIF), uploads via `FormData` (`sendPhoto` <= 10 MB → `sendDocument` <= 45 MB → link card). |
| Mixed album (`sendMediaGroup`) fails | Retries with `?name=large`, then falls back to sending each item individually so healthy media are never lost. |
| Video `19–40 MB` (up to `45 MB`) | Streamed directly to Telegram via zero-buffer `FixedLengthStream` multipart upload (~1–2 MB RAM, <2 ms CPU) with thumbnail & `supports_streaming: true`. Recipients 2..N reuse `file_id`. |
| Video `> 40 MB` (or `> 100 MB`) | In `best` mode, lazy-probes for a lower variant `<= 40 MB` and attaches **`⬇️ Download HD`**; if all variants exceed the limit, sends a Link Card with **`▶️ Play full video`** + **`⬇️ Download MP4`** (signed `/dl` streaming proxy supporting `Range`). |
| Media URL expired (`403`/`404`/`410`) | Automatically refreshes the tweet once via `/{user}/status/{tweetId}` and retries delivery. |
| Telegram HTTP `429` | If `retry_after <= 10s`, waits with jitter and retries; if `> 10s`, stops early and schedules retry in `retry_queue` without timing out the Worker. |
| Telegram HTTP `403` / `chat not found` | Automatically marks only that recipient chat `disabled` so other chats continue receiving normally. |
| FxTwitter HTTP `403` / `500` on `/media` | Cross-verifies via `/2/profile/<user>` (8s timeout, fast-fails before retries or `id:{x_user_id}` lookup): marks `protected` (`🔒`, `FX_403_PROTECTED`) only when `user.protected === true`, marks `suspended` (`🚫`, `FX_403_SUSPENDED`) only on confirmed suspension, and treats generic/public HTTP `403` as `FX_403_TRANSIENT` (failover-eligible, no false alert on first error). Empty X Syndication timelines (`entries: []`) are treated as `SYND_EMPTY_TIMELINE` (non-authoritative) so blocked accounts are never falsely reset to `active`. |
| FxTwitter transient `404` / `5xx` / `429` | Retries with Exponential Backoff + Jitter and `Cache-Control: no-cache`, fails over across `FXTWITTER_BASE_URLS`, and opens Circuit Breaker after repeated upstream failures. |
| Poison-pill tweet (repeated failures) | Retries up to 5 times in `retry_queue`, then moves to `dead_letter` (DLQ) and sends a 6h-cooldown Admin Alert without blocking newer posts. |
| FxTwitter `/statuses` HTTP `500` | Defaults to `/media`; falls back to `/media` automatically when `INCLUDE_REPOSTS=true`. |

---

## 7. Local Development, Testing & Backup/Restore

### Run automated unit & failure-injection tests

Requires **Node.js 22+** (`node:sqlite` built-in):

```powershell
cd cloudflare_worker
node --experimental-sqlite --test tests\worker.test.mjs
```

### Run locally against real local D1 (`wrangler dev`)

```powershell
cd cloudflare_worker

# 1. Apply D1 schema locally
npx wrangler d1 migrations apply STATE_DB --local

# 2. Create .dev.vars (git-ignored) with local test values
@"
TELEGRAM_BOT_TOKEN=123456:TEST_TOKEN
TELEGRAM_CHAT_ID=-1001234567890
TRIGGER_KEY=local-test-trigger-key
ADMIN_USER_ID=123456789
"@ | Set-Content -Path .dev.vars -Encoding UTF8

# 3. Start local Worker
npx wrangler dev --port 8787 --local
```

Test endpoints in a second PowerShell window:

```powershell
$base = "http://127.0.0.1:8787"
$headers = @{ "X-Trigger-Key" = "local-test-trigger-key" }

Invoke-RestMethod "$base/health"
Invoke-RestMethod "$base/status" -Headers $headers | ConvertTo-Json -Depth 5
Invoke-RestMethod "$base/run?dry_run=1" -Method Post -Headers $headers | ConvertTo-Json -Depth 5
```

### Backup & Restore D1 State

```powershell
# Export backup to file
Invoke-RestMethod "https://<your-worker>.workers.dev/export" -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } |
  ConvertTo-Json -Depth 8 | Set-Content backup.json -Encoding UTF8

# Validate backup (dry run) before restoring
Get-Content backup.json -Raw |
  Invoke-RestMethod "https://<your-worker>.workers.dev/restore?dry_run=1" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } -ContentType "application/json"

# Restore backup
Get-Content backup.json -Raw |
  Invoke-RestMethod "https://<your-worker>.workers.dev/restore" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } -ContentType "application/json"
```

---

## Inspiration & Special Thanks

Special thanks to the open-source projects that inspired and power parts of this workflow:

- [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) — for the Cloudflare Worker cron pattern, no-auth timeline polling ideas, and the inline **▶️ Play** card fallback for oversized videos.
- [`FxEmbed / FixTweet`](https://github.com/FxEmbed/FxEmbed) (`api.fxtwitter.com`) — for providing the free, no-auth public API that makes fetching X media metadata possible without API keys.

---

## Disclaimer

- **Independent Project:** `tw-to-tg` is an independent open-source tool and is not affiliated with, endorsed by, or associated with X Corp. (Twitter), Telegram, or FxEmbed/FxTwitter.
- **Responsible Use & Copyright:** Intended for personal media archiving and educational purposes only. Users are solely responsible for complying with X's Terms of Service, Telegram's Terms of Service, and all applicable copyright and privacy laws when archiving or redistributing media.
- **Third-Party Availability:** This project relies on public third-party endpoints (such as `api.fxtwitter.com`) that may change, rate-limit, or experience downtime without notice.

---

## License

Released under the [MIT License](LICENSE).
