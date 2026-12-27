<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/logo-light.png">
  <img alt="tw-to-tg logo" src=".github/assets/logo-light.png" width="84">
</picture>

<h1>tw-to-tg</h1>

[![Version](https://img.shields.io/badge/version-v1.2.1-blue)](https://github.com/hoangbao2908/tw-to-tg/releases)
[![CI Tests](https://github.com/hoangbao2908/tw-to-tg/actions/workflows/test.yml/badge.svg)](https://github.com/hoangbao2908/tw-to-tg/actions/workflows/test.yml)
[![Cloudflare Workers + D1](https://img.shields.io/badge/Cloudflare-Workers_%2B_D1-F38020?logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/workers/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<p><strong>Zero-auth, 24/7 X (Twitter) to Telegram media archiver.</strong> Automatically monitors X accounts and delivers <strong>original-quality photos, mixed photo+video albums, MP4 videos, and GIFs</strong> to your Telegram channels or Forum Topics — <strong>no paid X API, no login, and no cookies required</strong>.</p>

<p><img src=".github/social-preview.png" alt="tw-to-tg Social Preview" width="820"></p>

</div>

---

## Why `tw-to-tg`?

- **Zero-Auth & Free 24/7:** Runs standalone on Cloudflare Workers + D1 Free Tier with no paid X API keys, burner accounts, or session cookies at risk of suspension.
- **Original-Quality Media & Large Videos:** Archives original photos, mixed photo+video albums, GIFs, **MP4 videos up to 45 MB** (via zero-buffer streaming upload), signed **`⬇️ Download MP4` / `⬇️ Download HD`** links for oversized videos, and optional uncompressed photo files (`/doc on`).
- **100% Telegram ChatOps:** Manage monitored accounts, route accounts to multiple channels or Forum Topics via Inline Keyboard (`/route`), configure per-chat/topic content types with stateless bitmask toggles (`/chatmedia`), filter by media type/replies/keywords/NSFW, and archive single posts on demand (`/grab` or paste any X link — includes text & X Spaces).
- **Smart Adaptive Polling:** Automatically slows down quiet accounts and speeds back up when new posts drop — managed from Telegram (`/poll`) with a live Cloudflare Free Tier budget check and daily activity stats.
- **Resilient & Zero Data Loss:** Multi-provider zero-auth fallbacks, per-chat deduplication, automatic retry queue, and Dead-Letter Queue (DLQ) so temporary failures never block newer posts.
- **Fail-Closed Security:** Header-only API auth (`?key=` blocked), `ADMIN_USER_ID` lock, signed expiring download links restricted to `video.twimg.com`, and automatic secret redaction in logs.

---

## How It Works

```mermaid
flowchart LR
    Cron["Cron Trigger / Telegram Bot"] --> Worker["Cloudflare Worker<br/>(Scheduler + Multi-Provider Fetch)"]
    Worker <--> D1[("Cloudflare D1<br/>(State, Locks, Retry, DLQ)")]
    Worker --> TG["Telegram Channels & Forum Topics<br/>(Photos, Albums, Videos <= 45 MB, GIFs)"]
    Worker -. "Signed URL + Range" .-> DL["GET /dl Proxy<br/>(video.twimg.com)"]
```

1. **Zero-Write Idle Fast Path & Smart Scheduling:** The cron trigger wakes up (default every 5 min), skips all D1 writes when no accounts, retries, or backfills are due, and otherwise polls due accounts in LRU order within the subrequest budget.
2. **First-Run Baseline & Per-Chat Idempotency:** Adding a new account records its current timeline without flooding your channel; delivery is tracked per `(tweet_id, media_id, chat_id)` so retries never duplicate to chats that already received a post.
3. **3-Tier Media Delivery:** Direct URL delivery (0 RAM) → zero-buffer `FixedLengthStream` multipart upload (19–45 MB for videos) or `FormData` upload (photos/documents) → signed `/dl` download button + `▶️ Play full video` card.

---

## Quick Start (5-Minute Setup)

Requires **Node.js 22+** and a free Cloudflare account.

### Step 1: Prepare Telegram & Secrets

1. **Create a Bot (`TELEGRAM_BOT_TOKEN`):** Message **`@BotFather`** → `/newbot` → copy the Bot Token (`123456789:AAH...`).
2. **Create a Private Channel (`TELEGRAM_CHAT_ID`):** Create a Private Channel, add your bot as **Admin** with **Post Messages** permission, send a message, and forward it to **`@userinfobot`** or **`@IDBot`** to get the channel ID (starts with `-100...`).
3. **Get your personal `ADMIN_USER_ID`:** Message **`@userinfobot`** or **`@IDBot`** directly to get your positive integer User ID (or send `/id` to your bot after deploying).
4. **Generate a strong `TRIGGER_KEY`** (24+ random characters):
   ```powershell
   -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
   ```

### Step 2: Deploy to Cloudflare Workers + D1

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
```

1. Paste the printed `database_id` into `cloudflare_worker/wrangler.toml` (git-ignored) under `[[d1_databases]]` (`binding = "STATE_DB"`).
2. Apply the D1 schema (choose **one** method; do **not** mix both on the same database):
   ```powershell
   # Method A (Recommended for CLI & upgrades): apply versioned migrations
   npx wrangler d1 migrations apply STATE_DB --remote

   # Method B (Fresh install with a single file, or paste schema.sql into D1 Console)
   npx wrangler d1 execute STATE_DB --remote --file=schema.sql
   ```
3. Set required secrets (encrypted on Cloudflare, never committed to Git):
   ```powershell
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TRIGGER_KEY
   npx wrangler secret put ADMIN_USER_ID
   # Optional: override SHA-256 webhook secret derived from TRIGGER_KEY
   # npx wrangler secret put WEBHOOK_SECRET
   ```
4. Deploy, register the Telegram webhook (`POST` + header auth only), and verify:
   ```powershell
   npx wrangler deploy
   Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/setup-webhook" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
   Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/status" -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
   ```

> **Tip:** Forward any post from a Telegram Channel to your bot in private chat to add it with one tap (**`➕ Add this chat`**) and jump straight into picking its X accounts (**`⚙️ Select accounts`**).

---

## Everyday Telegram Commands

Send commands in a **direct private chat with your bot** (restricted to `ADMIN_USER_ID`):

| Command | Purpose |
|---|---|
| `/add @user1 [user2] [--force]` | Validate profile (accepts @user or X/mirror URLs; deduped by username & X User ID) and start monitoring |
| `/list` | Show monitored accounts, status icons, sent counts, `/doc`, and `/language` |
| `/route` *(alias: `/listchat`)* | Choose which X accounts each chat/topic receives via Inline Keyboard |
| `/grab <x_status_url>` | Archive a single X post immediately (or paste an X link directly) |
| `/check [user]` | Poll immediately in fast interactive mode (20s soft guard, edits status in place) |
| `/backfill @user [1-50] [force]` | Backfill recent media posts (Batch 1 runs immediately; exact per-chat dedup; `force` resends) |
| `/poll [set\|@user\|all\|budget\|stats]` | Tune Global/Fixed/Adaptive intervals, view CF budget & daily analytics |
| `/video [mode best\|eco\|off\|max 20-45]` | Configure 3-tier streaming video upload & `/dl` link button |
| `/sensitive [@user] [off\|on\|skip\|inherit]` | Control NSFW spoiler blur or skip globally or per account |
| `/filter @user [media\|reposts\|quotes\|allow\|block\|reset]` | Set per-account media and keyword filters |
| `/doc [on\|off]` / `/language [en\|vi]` | Toggle uncompressed photo documents / switch EN or VI |

---

## Engineering Highlights

| Area | Implementation |
|---|---|
| **Multi-Provider Zero-Auth Fetch** | Pipeline A timeline (`FxTwitter` → optional `FXEMBED_MIRROR_URLS` → built-in `X Syndication` → optional RSS) & Pipeline B single-tweet hydration (`FxTwitter` → built-in `VxTwitter` → built-in `X Syndication CDN`), with strict HTTP 200 validation (`FX_BAD_SCHEMA`, `VX_BAD_JSON`, `SYND_BOT_WALL`, `SYND_BAD_JSON`, `RSS_BAD_XML`, `UPSTREAM_404_ENDPOINT` separated from valid empty & `SYND_EMPTY_TIMELINE`), mirror fallback on `/add`, per-provider circuit breakers + metrics (`provider_metrics`), On-Demand Shadow Diff (`/providers shadow @user`), `id:{x_user_id}` rename recovery, and `/2/profile` verification. |
| **3-Tier Video & Media Pipeline** | Direct URL (`<= 19 MB`), zero-buffer `FixedLengthStream` multipart upload (`19–45 MB`, configurable `best` / `eco` / `off`), `file_id` reuse across chats, magic-byte validation, mixed album per-item fallback, and HMAC-signed `GET / HEAD /dl` streaming proxy with `Range` support & expired-URL refresh. |
| **Polling Scheduler & Free Tier Guard** | Global, isolated Fixed, and 5-tier **Adaptive** intervals (step-ladder + 7d activity cap + instant snap-back), auto-staggering, Zero-Write Idle Tick Fast Path (`hasPendingCronWork`), UTC daily account stats (`account_daily_stats`, 35d retention), live CF Free Tier budget simulator, and `SubrequestBudget` (`40/50`). |
| **Reliability & Data-Loss Prevention** | Atomic D1 lease locks (`poll_locks`), per-chat `(tweet_id, media_id, chat_id)` dedup, `retry_queue`, **Pending Hydration Queue** (`pending_tweets` with atomic claim, fail-closed *Persist-Before-Bookmark*, paused-account Idle Fast Path guard, and anti-starvation budget caps: `Retry 3/30% → Pending 3/25% → Live Polling ≥18/40` when accounts are due), `dead_letter` (DLQ with full hydration metadata restore on `/retry`), resumable `backfill_jobs`, structured JSON logs, and 6h-cooldown Admin Alerts. |
| **Fail-Closed Security** | Mandatory `TRIGGER_KEY` & `ADMIN_USER_ID`, `?key=` disabled (`400`), header-only auth, `timingSafeEqual`, SHA-256 webhook secret, strict `video.twimg.com` allowlist on `/dl`, payload size caps (`1 MB` webhook, `10 MB` restore), and automatic secret redaction. |
| **Testing & CI** | Automated unit & failure-injection suite (`node:sqlite`, `cloudflare_worker/tests/worker.test.mjs`) running on Node 22 via GitHub Actions. |

---

## Deep-Dive Reference

<details>
<summary><strong>All Telegram Bot Commands (26 commands &amp; aliases)</strong></summary>

| Command | Aliases | Description |
|---|---|---|
| `/list` | `/accounts` | Show monitored accounts (`🟢` active, `⏸` paused, `⚠️` error, `🔒` protected, `🚫` suspended), sent counts, errors, `/doc`, `/language` |
| `/add @user1 [user2] [--force]` | — | Validate profile via FxTwitter (accepts @user or X/mirror URLs, sanitizes invisible chars, deduped by username & X User ID; logs rejections/errors to `/logs`) and add to D1 |
| `/remove @user1 [user2]` | `/del`, `/rm` | Stop monitoring account(s) |
| `/pause @user` | — | Pause polling an account without losing its bookmark or history |
| `/resume @user` | — | Resume polling a paused account |
| `/account @user` | — | Inspect X User ID, username aliases, poll mode/interval, sensitive mode, error counts, next retry/schedule, last error, and subscribed channels |
| `/route` | `/channels`, `/listchat`, `/listchats`, `/chats` | Open recipient chats & **Inline Keyboard routing menu** (`All` / `Custom` / `Muted`, 8/page) + **`🎛 Media types`** shortcut |
| `/chatmedia [default\|<chat_id[_topic_id]> csv\|inherit]` | — | Configure allowed content types (`photo,video,gif,voice,text`) globally or per chat/topic via stateless 5-bit bitmask UI (`Save`/`Inherit`/`Cancel`; `text`/`voice` OFF by default) |
| `/listchat` | `/route` | List recipient chats/topics and open the routing menu |
| `/addchat <chat_id> [thread_id] [topic_name]` | — | Verify bot access via `getChat` and add a chat, channel, or Forum Topic (also accepts `<chat_id>:<thread_id>`) |
| `/removechat <chat_id[:thread_id]>` | `/delchat` | Remove a recipient chat, channel, or Forum Topic target |
| `/grab <x_status_url>` | — | Archive a single X post immediately (or paste an X status URL in private chat) |
| `/poll [set <iv>\|@user adaptive\|fixed <iv>\|global\|all adaptive\|global\|budget\|stats [7d\|30d\|@user]]` | — | Configure Global/Fixed/Adaptive polling intervals, bulk-switch non-fixed accounts, simulate CF Free Tier budget, and inspect actual daily stats vs estimated savings |
| `/video [mode best\|eco\|off\|max 20-45]` | — | Configure 3-tier video streaming upload & inspect `/dl` download button status |
| `/sensitive [@user] [off\|on\|skip\|inherit]` | `/spoiler` | Toggle NSFW spoiler blur / skip globally or per account (default: `off`) |
| `/filter @user [media\|reposts\|replies\|quotes\|allow\|block\|reset]` | — | Configure per-account media, reply, repost, quote & keyword filters |
| `/providers [reset [name\|all]\|shadow @user]` | — | Inspect circuit breakers (+ remaining cooldown), reset CBs, view per-provider metrics (`OK%`, avg latency, `bad_schema`/`empty_200`), pending hydration count, and run dry-run Shadow Diff |
| `/check [user]` | — | Poll immediately in fast interactive mode (`1` attempt/provider, 20s soft time guard, edits status message in place with elapsed time) |
| `/backfill @user [1-50] [force]` | — | Backfill up to `N` media posts (Batch 1 runs immediately, remainder continues via cron with ETA + completion notice; `force` resends); also supports `status`, `resume`, `cancel` |
| `/dlq` | — | List tweets in the Dead-Letter Queue |
| `/retry <tweet_id\|all>` | — | Move failed tweet(s) from DLQ back into `retry_queue` |
| `/logs [errors\|runs] [@user] [limit]` | — | Query recent poll runs or error logs with Error Codes |
| `/doc [on\|off]` | — | Toggle sending original uncompressed photo files (`sendDocument`) |
| `/language [en\|vi]` | `/lang` | Switch bot replies & caption language (`en` default, or `vi`) |
| `/tz [zone\|+7]` | `/timezone` | Set display timezone for timestamps & ETAs (e.g. `Asia/Ho_Chi_Minh`, `+7`, `UTC`) |
| `/backup` | — | Export a JSON backup (`version: 2`) of D1 state directly to your chat |
| `/id` | — | Show your Telegram User ID & Chat ID (never hits D1; works before `ADMIN_USER_ID` is set) |
| `/help` | `/start` | Show command reference |

> **Note on `/poll stats`:** `polls` = `ok_new + ok_empty + errors`; `new_tweets` counts each processed tweet once (including tweets queued to `retry_queue`); `hit_rate = (polls - empty - errors) / (polls - errors)` (`—` when `0` successful polls). **Actual** stats are shown separately from **Estimated savings** vs all accounts at the current Global interval.

</details>

<details>
<summary><strong>Configuration Variables (<code>[vars]</code> in <code>wrangler.toml</code>)</strong></summary>

| Variable | Default | Description |
|---|---|---|
| `TARGET_ACCOUNTS` | `"NASA,SpaceX"` | Initial X accounts (before dynamic `/add` / `/remove` management in D1) |
| `MEDIA_TYPES` | `"photo,video,gif"` | Comma-separated default content types (`photo,video,gif,voice,text`; `voice` & `text` are **OFF** by default) |
| `SEND_AS_DOCUMENT` | `"false"` | Also send uncompressed original photo files via `sendDocument` (`/doc on\|off`) |
| `BOT_LANGUAGE` | `"en"` | Bot reply & caption language (`en` or `vi`, switchable via `/language`) |
| `BOT_TIMEZONE` | `""` | Optional display timezone (empty = `Asia/Ho_Chi_Minh` when `vi`, else `UTC`; switchable via `/tz`) |
| `INCLUDE_REPOSTS` | `"false"` | Try `/statuses` first to include reposts before falling back to `/media` |
| `INCLUDE_REPLIES` | `"false"` | Include X replies (OFF by default to keep archive channels clean) |
| `MAX_PAGES_PER_POLL` | `"1"` | Initial timeline pages per poll (auto-expands up to `3` if bookmark is older) |
| `MAX_TWEETS_PER_RUN` | `"5"` | Max new tweets delivered per account per run |
| `MAX_SUBREQUESTS_PER_RUN` | `"40"` | Safety guard below Cloudflare Free Tier's `50` subrequests/invocation limit |
| `MAX_BACKFILL_COUNT` | `"50"` | Upper limit for `/backfill @user [1-50]` |
| `SEND_DELAY_MS` | `"1200"` | Minimum pacing delay (ms) between Telegram sends to avoid rate limits |
| `ENABLE_ADMIN_ALERTS` | `"true"` | Send 6h-cooldown admin alerts for account blocks/3×404, DLQ moves, and `TG_401`/`DB_WRITE_FAIL` |
| `SENSITIVE_MODE` | `"off"` | Default NSFW handling: `off` (normal), `on` (Telegram spoiler blur), or `skip` |
| `MAX_RECIPIENTS` | `"10"` | Maximum recipient chats/topics (`1–25`) |
| `INCLUDE_QUOTE_MEDIA` | `"false"` | Also extract media attached to quoted tweets |
| `INCLUDE_ALT_TEXT` | `"false"` | Include concise image `ALT` text inside captions |
| `CRON_TICK_MINUTES` | `"5"` | Matches `crons = ["*/5 * * * *"]` (set `"1"` if using `*/1 * * * *`) |
| `GLOBAL_POLL_INTERVAL_SEC` | `"300"` | Default Global polling interval (`60–86400s`, adjustable via `/poll set`) |
| `ADAPTIVE_MIN_INTERVAL_SEC` | `"300"` | Minimum Adaptive polling interval (`60–86400s`, clamped `>= CRON_TICK_MINUTES * 60`) |
| `ADAPTIVE_MAX_INTERVAL_SEC` | `"5400"` | Maximum Adaptive polling interval (`60–86400s`, clamped `>= ADAPTIVE_MIN_INTERVAL_SEC`) |
| `VIDEO_UPLOAD_MODE` | `"best"` | Video strategy: `best` (stream up to `MAX_VIDEO_UPLOAD_MB`), `eco` (prefer `<= 19 MB` URL first), or `off` |
| `MAX_VIDEO_UPLOAD_MB` | `"40"` | Streaming upload cap (`20–45 MB`; `api.telegram.org` hard cap is `50 MB`) |
| `MAX_LARGE_VIDEO_UPLOADS_PER_RUN` | `"1"` | Max `19–45 MB` videos streamed per cron run (`1–2`; extra videos defer safely) |
| `DOWNLOAD_LINK_TTL_DAYS` | `"7"` | Signed `/dl` download link lifetime (`1–30` days) |
| `WORKER_PUBLIC_URL` | `""` | Optional override; auto-saved when running `POST /setup-webhook` |
| `TELEGRAM_API_BASE_URL` | `""` | Optional self-hosted Telegram Bot API server base URL (empty = `api.telegram.org`) |
| `FXTWITTER_BASE_URL` | `"https://api.fxtwitter.com"` | Primary FxTwitter API endpoint |
| `FXEMBED_MIRROR_URLS` | `""` | Optional comma-separated **FxTwitter-v2-compatible** mirror endpoints (do **not** put `api.vxtwitter.com` here — it is built in for Pipeline B automatically) |
| `ENABLE_VXTWITTER_FALLBACK` | `"true"` | Built-in zero-auth single-tweet fallback (`api.vxtwitter.com`) |
| `ENABLE_SYNDICATION_FALLBACK` | `"true"` | Built-in zero-auth X Syndication fallback (single-tweet CDN + Tier 3 emergency timeline) |
| `RSS_FALLBACK_URL_TEMPLATES` | `""` | Optional comma-separated RSS/Atom feed templates containing `{username}` |

</details>

<details>
<summary><strong>HTTP Endpoints &amp; Security Model</strong></summary>

All protected endpoints use **fail-closed authentication**: if `TRIGGER_KEY` is missing, they return `503`. Credentials must be passed via the **`X-Trigger-Key`** or **`Authorization: Bearer <key>`** header — passing `?key=` in the URL is disabled and returns **`400 Bad Request`**.

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /health` | Public | Health check (`{"ok": true}`) |
| `GET \| HEAD /dl?t=...&u=...&m=...&p=...&fn=...&exp=...&v=2&sig=...` | Signed HMAC-SHA256 | Zero-RAM streaming MP4 download proxy (`v=2` binds filename `fn`, legacy `v=1` fallback until `v1.3.0`, `Range` support, manual redirect allowlist `https://video.twimg.com`, edge positive/negative cache with `dryRun: true`) |
| `GET /status` | Header | D1 state, accounts, recipients, polling budget, video config, provider circuit breakers & metrics, pending hydration/retry/DLQ/backfill counts |
| `GET /logs?type=errors\|runs&account=&code=&limit=20` | Header | Query structured poll runs or error history |
| `GET /probe?user=<handle>` | Header | Run live `lookupProfileDetailed` check from the Worker edge for diagnostics |
| `GET /export` *(optional `?full=1` or `?table=<name>&limit=1000&cursor=0`)* | Header | Download compact D1 state backup JSON (`version: 2`) or paginated table export |
| `POST /run?backfill=0&dry_run=0` | Header | Trigger a poll manually (`GET /run` returns `405`) |
| `POST /restore?dry_run=1` | Header | Validate (`dry_run=1`) or restore a `version: 2` JSON backup (`<= 10 MB`; acquires poll lock, `409` on conflict; `GET` returns `405`) |
| `POST /setup-webhook` | Header | Register Telegram webhook (SHA-256 secret) & menu commands (`GET` returns `405`) |
| `POST /webhook` | Telegram Secret Header | Receives Telegram Bot updates (`X-Telegram-Bot-Api-Secret-Token`, `application/json`, `<= 1 MB`) |

See [SECURITY.md](SECURITY.md) for supported versions, vulnerability reporting, secret safety, and scope.

</details>

<details>
<summary><strong>Technical Limits, Reliability &amp; Automatic Fallbacks</strong></summary>

| Scenario | Behavior |
|---|---|
| Photo `width + height > 10000` or aspect ratio > `20:1` | Preview uses `?name=large`; original `?name=orig` is still sent when `/doc on` (`SEND_AS_DOCUMENT=true`) is enabled. |
| Telegram rejects photo URL (`> 5 MB` URL-fetch limit) | Automatically downloads binary, checks magic bytes (JPEG/PNG/WEBP/GIF), uploads via `FormData` (`sendPhoto` `<= 10 MB` → `sendDocument` `<= 45 MB` → link card). |
| Mixed album (`sendMediaGroup`) fails | Retries with `?name=large`, then falls back to sending each item individually so healthy media are never lost. |
| Video `19 MB – MAX_VIDEO_UPLOAD_MB` (default `40 MB`, max `45 MB`) | Streamed directly to Telegram via zero-buffer `FixedLengthStream` multipart upload (~1–2 MB RAM, <2 ms CPU) with thumbnail & `supports_streaming: true`. Recipients 2..N reuse `file_id`. |
| Video `> MAX_VIDEO_UPLOAD_MB` (default `40 MB`, max `45 MB`) | In `best` mode, lazy-probes for a lower variant `<= MAX_VIDEO_UPLOAD_MB` and attaches **`⬇️ Download HD`**; if all variants exceed the limit, sends a Link Card with **`▶️ Play full video`** + **`⬇️ Download MP4`** (signed `/dl` streaming proxy supporting `Range`). |
| Media URL expired (`403` / `404` / `410`) | Automatically refreshes the tweet once via Pipeline B (`FxTwitter` → `VxTwitter` → `X Syndication CDN`) and retries delivery. `/dl` performs the same refresh on expired `video.twimg.com` links. |
| Telegram HTTP `429` | If `retry_after <= 10s`, waits with jitter and retries; if `> 10s`, stops early and schedules retry in `retry_queue` without timing out the Worker. |
| Telegram HTTP `403` / `chat not found` | Automatically marks only that recipient chat `disabled` so other chats continue receiving normally. |
| FxTwitter HTTP `403` / `500` on `/media` | Cross-verifies via `/2/profile/<user>` (8s timeout, fast-fails before retries or `id:{x_user_id}` lookup): marks `protected` (`🔒`, `FX_403_PROTECTED`) only when `user.protected === true`, marks `suspended` (`🚫`, `FX_403_SUSPENDED`) only on confirmed suspension, and treats generic/public HTTP `403` as `FX_403_TRANSIENT` (failover-eligible, no false alert on first error). Empty X Syndication timelines (`entries: []`) are treated as `SYND_EMPTY_TIMELINE` (non-authoritative) so blocked accounts are never falsely reset to `active`. |
| FxTwitter transient `404` / `5xx` / `429` | Retries with Exponential Backoff + Jitter and `Cache-Control: no-cache`, fails over across `FXEMBED_MIRROR_URLS`, `X Syndication`, and optional `RSS_FALLBACK_URL_TEMPLATES` (and optional multi-URL `FXTWITTER_BASE_URLS` if set), and opens the per-provider Circuit Breaker after repeated upstream failures. |
| Poison-pill tweet (repeated failures) | Retries up to 5 times in `retry_queue` (configurable via `MAX_TWEET_RETRIES`), then moves to `dead_letter` (DLQ) and sends a 6h-cooldown Admin Alert without blocking newer posts. |
| FxTwitter `/statuses` HTTP `500` | Defaults to `/media`; falls back to `/media` automatically when `INCLUDE_REPOSTS=true`. |

</details>

<details>
<summary><strong>Project Structure</strong></summary>

```text
tw-to-tg/
├── .github/
│   ├── ISSUE_TEMPLATE/               # Bug report & feature request templates
│   └── workflows/
│       └── test.yml                  # GitHub Actions CI (Node 22 + D1 SQLite tests)
├── cloudflare_worker/
│   ├── migrations/
│   │   ├── 0001_init.sql             # Cloudflare D1 SQLite schema (11 tables)
│   │   ├── 0002_topics_and_filters.sql # Forum Topics, /sensitive, and per-account filters
│   │   ├── 0003_polling_scheduler.sql  # Global/Fixed polling scheduler columns & index
│   │   ├── 0004_adaptive_polling.sql   # Adaptive polling columns & account_daily_stats table
│   │   ├── 0005_pending_hydration_and_providers.sql # Pending hydration queue & provider_metrics table
│   │   ├── 0006_backfill_ux_and_notify.sql # Backfill force/notify/skipped/reason columns
│   │   └── 0007_text_voice_and_chat_media_types.sql # Per-chat allowed_media_types & include_replies
│   ├── scripts/
│   │   ├── benchmark-report.mjs      # Redacted benchmark Markdown report generator (`npm run bench:report`)
│   │   └── smoke-providers.mjs       # Optional manual live smoke test for zero-auth providers
│   ├── src/
│   │   ├── providers/
│   │   │   ├── contract.js           # NormalizedTweet schema, 5 content types, bitmask & hasAnyNativeMedia
│   │   │   ├── fxtwitter.js          # FxTwitter v2 + FxEmbed mirrors (+ id:{x_user_id} recovery)
│   │   │   ├── vxtwitter.js          # VxTwitter single-tweet hydration adapter
│   │   │   ├── syndication.js        # Zero-auth X Syndication CDN + __NEXT_DATA__ timeline
│   │   │   ├── rss.js                # Optional RSS/Atom fallback reader
│   │   │   └── index.js              # Multi-provider router & per-provider circuit breakers
│   │   ├── storage/                  # Acyclic modular D1 repositories (11 modules, <= 728 lines each)
│   │   │   ├── helpers.js            # Shared D1 helpers, createTrackedD1 & target re-exports
│   │   │   ├── schema.js             # Schema DDL, v7 gate, KV migration & daily_d1_writes counter
│   │   │   ├── settings.js           # Global Worker/Bot settings & default_media_types
│   │   │   ├── accounts.js           # Account CRUD, bookmark updates & polling eligibility
│   │   │   ├── account_queries.js    # Filters, sensitive mode resolution & account lookups
│   │   │   ├── account_stats.js      # Poll modes, scheduling & daily activity stats
│   │   │   ├── routing.js            # Recipient chats, Forum Topics & per-chat media types
│   │   │   ├── media.js              # Per-chat dedup, markMediaBatch & pruning
│   │   │   ├── queues.js             # Retry queue, DLQ, pending hydrations, backfill & atomic poll lock
│   │   │   ├── metrics.js            # Poll runs, provider metrics, CB state & periodic maintenance
│   │   │   └── backup.js             # Compact/paginated export, strict validation & safe restore
│   │   ├── utils/                    # Pure leaf utilities (0 I/O, 0 DB, 0 HTTP)
│   │   │   ├── html.js               # escapeHtml
│   │   │   ├── target.js             # Recipient/topic key parsing (`chatId_threadId`) & normalization
│   │   │   ├── url.js                # HTTPS/local URL validation & SSRF/private-IP guard
│   │   │   └── callback.js           # Strict UTF-8 <= 64-byte callback_data builder
│   │   ├── index.js                  # Cron trigger, RunContext, Union Fetch & HTTP endpoints
│   │   ├── bot.js                    # Interactive Telegram Bot commands (EN/VI, stateless cm:* bitmask)
│   │   ├── error_ux.js               # Human-readable error explanations & local ETAs
│   │   ├── fx.js                     # Backward-compatible re-export shim
│   │   ├── scheduler.js              # Polling intervals, staggering & CF Free Tier budget calculator
│   │   ├── storage.js                # Backward-compatible re-export shim for ./storage/*.js
│   │   ├── telegram.js               # Telegram delivery (photos, albums, streaming video, voice/Space, text)
│   │   ├── time.js                   # Local timezone formatting & /tz helpers
│   │   ├── retry.js                  # ErrorCodes, backoff+jitter, timeout & SubrequestBudget
│   │   ├── logger.js                 # Structured JSON logger & Admin Alert Digest
│   │   └── security.js               # Fail-closed auth, timingSafeEqual, /dl HMAC v2 & secret redaction
│   ├── tests/
│   │   ├── helpers/memory_d1.mjs     # Shared SQLite in-memory D1 test double with read/write stats
│   │   ├── schema.test.mjs           # Schema parity 0001 -> 0007 & cold-start gate
│   │   ├── v118_hardening.test.mjs   # Atomicity, /dl v2 + cache, RunContext, D1 budget & /export
│   │   ├── v120_content_and_chatmedia.test.mjs # text/voice/Space, hasAnyNativeMedia, Union Fetch & cm:*
│   │   ├── v121_modular_and_ci.test.mjs # Atomic lock race, safeCallbackData, URL guard, DAG & zero-auth scan
│   │   └── worker.test.mjs           # Core regression & failure-injection suite
│   ├── schema.sql                    # Consolidated D1 schema for fresh installs (14 tables, v1.2.1)
│   ├── wrangler.toml.example         # Copy to wrangler.toml & set your D1 database_id
│   ├── package.json
│   └── README.md
├── LICENSE
├── SECURITY.md
└── README.md
```

</details>

<details>
<summary><strong>Local Development, Testing &amp; Backup/Restore</strong></summary>

### Run automated unit & failure-injection tests

Requires **Node.js 22+** (`node:sqlite` built-in):

```powershell
cd cloudflare_worker
npm test
# or: node --experimental-sqlite --test tests\*.test.mjs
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
# Export backup to file (append ?full=1 to include full sent_media history)
Invoke-RestMethod "https://<your-worker>.workers.dev/export" -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } |
  ConvertTo-Json -Depth 8 | Set-Content backup.json -Encoding UTF8

# Validate backup (dry run) before restoring
Get-Content backup.json -Raw |
  Invoke-RestMethod "https://<your-worker>.workers.dev/restore?dry_run=1" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } -ContentType "application/json"

# Restore backup
Get-Content backup.json -Raw |
  Invoke-RestMethod "https://<your-worker>.workers.dev/restore" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" } -ContentType "application/json"
```

</details>

---

## Inspiration & Special Thanks

Special thanks to the open-source projects that inspired and power parts of this workflow:

- [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) — for the Cloudflare Worker cron pattern, no-auth timeline polling ideas, and the inline **▶️ Play** card fallback for oversized videos.
- [`FxEmbed / FixTweet`](https://github.com/FxEmbed/FxEmbed) (`api.fxtwitter.com`) — for providing the free, no-auth public API for X timelines and media metadata.
- [`BetterTwitFix / VxTwitter`](https://github.com/dylanpdx/BetterTwitFix) (`api.vxtwitter.com`) — for providing the free, no-auth public API used as a built-in single-tweet fallback provider.

---

## Disclaimer

- **Independent Project:** `tw-to-tg` is an independent open-source tool and is not affiliated with, endorsed by, or associated with X Corp. (Twitter), Telegram, Cloudflare, FxEmbed/FxTwitter, or VxTwitter/BetterTwitFix.
- **Responsible Use, Public Content & Copyright:** Intended for personal archiving of **public** posts and educational purposes only (it does not bypass protected/private account restrictions). Users are solely responsible for complying with X's Terms of Service, Telegram's Terms of Service, all applicable copyright and privacy laws, and how they share signed `/dl` download links.
- **Third-Party Availability:** This project relies on public third-party endpoints (such as `api.fxtwitter.com`, `api.vxtwitter.com`, and X public syndication endpoints) that may change, rate-limit, or experience downtime without notice.

---

## License

The source code of `tw-to-tg` is released under the [MIT License](LICENSE).

> **Brand & Artwork Notice:** The `tw-to-tg` name, logos (`.github/assets/`), and social preview artwork (`.github/social-preview.png`) are **excluded from the MIT License** and may not be reused for other projects without permission. Third-party names, trademarks, and marks (including X, Telegram, and GitHub) belong to their respective owners and are used strictly for non-commercial descriptive reference. See [.github/assets/LICENSE.md](.github/assets/LICENSE.md) for details.
