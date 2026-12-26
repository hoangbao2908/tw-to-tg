# Security Policy

## Supported Versions

Security fixes are applied to the latest release line running on Cloudflare Workers + D1.

| Version | Supported |
|---|---|
| `1.1.x` | ✅ Yes |
| `< 1.1.0` | ❌ No — please upgrade to the latest release |

## Reporting a Vulnerability

**Please do NOT report security vulnerabilities through public GitHub Issues, Pull Requests, or Discussions.**

Instead, submit a private report via **GitHub Private Vulnerability Reporting**:

- https://github.com/hoangbao2908/tw-to-tg/security/advisories/new

When reporting, please include:
1. A clear description of the vulnerability and its potential impact.
2. Steps to reproduce (or a minimal proof of concept).
3. Affected file(s), endpoint(s), or Bot command(s).
4. Any suggested fix or mitigation (optional).

### Response Timeline
- Initial acknowledgment: within **72 hours**.
- Triage & fix/advisory: as soon as reasonably possible once reproduced and verified.

## Secret Safety Reminder

If you are opening a regular bug report or sharing logs:
- **Never** post your `TELEGRAM_BOT_TOKEN`, `TRIGGER_KEY`, `WEBHOOK_SECRET`, or private `TELEGRAM_CHAT_ID` / `ADMIN_USER_ID`.
- **Never** commit `cloudflare_worker/wrangler.toml`, `cloudflare_worker/.dev.vars`, or `.env`.
- **Never** publish exported D1 JSON backups (`/export`, `/backup`), as they contain monitored accounts and private recipient chat IDs.
- **Never** set `ALLOW_INSECURE_DEV=true` in production.
- If a secret is ever exposed publicly, rotate it immediately (`@BotFather` `/revoke` for the bot token and `npx wrangler secret put` for Worker secrets). Note that rotating `TRIGGER_KEY` immediately invalidates existing signed `/dl` download links and changes the derived webhook secret — re-run `POST /setup-webhook` afterwards unless a custom `WEBHOOK_SECRET` is configured.

## Security Scope

In scope:
- Authentication or authorization bypass on Worker HTTP endpoints (`/run`, `/status`, `/logs`, `/probe`, `/export`, `/restore`, `/setup-webhook`, `/webhook`).
- Signed download proxy (`GET /dl` and `HEAD /dl`) vulnerabilities: HMAC-SHA256 signature verification bypass, expiration (`exp`) bypass, open-proxy/SSRF bypass outside `https://video.twimg.com`, path traversal, or `Content-Disposition` filename injection.
- Unauthorized execution of Telegram Bot admin commands or inline keyboard callbacks.
- Secret leakage in logs, error messages, or API responses.
- Violation of the strict Zero-Auth policy (no X cookies, guest tokens, login credentials, or paid X API keys).
