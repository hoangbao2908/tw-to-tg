# tw-to-tg

**Zero-auth, 24/7 X (Twitter) to Telegram media archiver** powered by **Cloudflare Workers + Cloudflare D1**. Automatically monitors selected X accounts and delivers **original-quality photos, mixed photo+video albums, MP4 videos, and GIFs** to your Telegram Private Channel — **no paid X API, no login, and no cookies required**.

---

## Highlights

- **Zero-Auth & 100% Serverless:** Runs free on **Cloudflare Workers + D1** (`STATE_DB`), with automatic 1-time migration from legacy KV (`state:v1`).
- **Full Media Support & Hardening:** Original photos (`?name=orig`), mixed albums (`sendMediaGroup` with per-item fallback), FormData upload fallback when Telegram rejects URLs, magic-bytes & extension validation, MP4 videos, GIFs, and optional **`/doc on`** uncompressed files.
- **Data-Loss Prevention & Resilience:** Per-chat delivery tracking, **Retry Queue + Dead-Letter Queue (DLQ)**, **Subrequest Budget Guard (40/50)**, Exponential Backoff + Jitter, Circuit Breaker, and multi-upstream fallback (`FXTWITTER_BASE_URLS`).
- **Hardened Security:** Fail-closed auth (`TRIGGER_KEY`, `ADMIN_USER_ID`, SHA-256 webhook secret), `POST` + header-only endpoints (`?key=` disabled), constant-time comparisons, and automatic secret redaction in logs/errors.
- **Full ChatOps via Telegram Bot:** `/add`, `/remove`, `/pause`, `/resume`, `/account`, `/list`, `/listchat`, `/addchat`, `/removechat`, `/check`, `/backfill`, `/dlq`, `/retry`, `/logs`, `/doc`, `/language`, `/backup`, `/id`, `/help`.
- **Proactive Admin Alert Digest (6h cooldown):** Alerts only on 3 actionable events: account blocked/3× 404, tweet moved to DLQ, and critical auth/DB failures (`TG_401_UNAUTHORIZED`, `DB_WRITE_FAIL`).

---

## Project Structure

```text
tw-to-tg/
├── .github/workflows/test.yml    # GitHub Actions CI (Node 22 + D1 SQLite tests)
├── cloudflare_worker/
│   ├── migrations/
│   │   └── 0001_init.sql         # Cloudflare D1 schema (11 tables)
│   ├── src/
│   │   ├── index.js              # Cron trigger, retry/backfill orchestration & HTTP endpoints
│   │   ├── bot.js                # Interactive Telegram Bot commands (EN/VI)
│   │   ├── fx.js                 # Multi-upstream FxTwitter client, profile lookup & media probe
│   │   ├── storage.js            # Cloudflare D1 storage, locks, DLQ, backfill jobs & backups
│   │   ├── telegram.js           # Telegram delivery, FormData fallbacks & magic-bytes check
│   │   ├── retry.js              # ErrorCodes, backoff+jitter, timeout & SubrequestBudget
│   │   ├── logger.js             # Structured JSON logger & Admin Alert Digest
│   │   └── security.js           # Fail-closed auth, timingSafeEqual & secret redaction
│   ├── tests/worker.test.mjs     # Unit & failure-injection tests (node:sqlite)
│   ├── wrangler.toml.example     # Copy to wrangler.toml & set D1 database_id
│   ├── package.json
│   └── README.md
├── LICENSE
└── README.md
```

---

## Deploy on Cloudflare Workers + D1

1. Create a bot via **`@BotFather`** and add it as **Admin** to your Private Channel.
2. Provision D1 and deploy:

```powershell
cd cloudflare_worker
Copy-Item wrangler.toml.example wrangler.toml
npx wrangler login
npx wrangler d1 create tw-to-tg-db
# Paste database_id into wrangler.toml under [[d1_databases]]
npx wrangler d1 migrations apply STATE_DB --remote
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put TRIGGER_KEY
npx wrangler secret put ADMIN_USER_ID
npx wrangler deploy
```

3. Register the webhook once (`POST` + header — `?key=` is disabled):

```powershell
Invoke-RestMethod "https://<your-worker>.<subdomain>.workers.dev/setup-webhook" -Method Post -Headers @{ "X-Trigger-Key" = "<TRIGGER_KEY>" }
```

## Running Tests

```powershell
cd cloudflare_worker
node --experimental-sqlite --test tests\worker.test.mjs
```

## Inspiration & License

Inspired by [`Mehran/x-monitor`](https://github.com/Mehran/x-monitor) and powered by [`FxEmbed / FixTweet`](https://github.com/FxEmbed/FxEmbed). Released under the [MIT License](LICENSE).
