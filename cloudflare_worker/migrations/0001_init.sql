-- tw-to-tg Cloudflare D1 schema (v0.2.0)

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  account_key TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  x_user_id TEXT,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  is_monitored INTEGER NOT NULL DEFAULT 1,
  last_tweet_id TEXT,
  last_checked_at TEXT,
  last_success_at TEXT,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  consecutive_404 INTEGER NOT NULL DEFAULT 0,
  next_poll_at TEXT,
  last_error_code TEXT,
  last_error TEXT,
  sent_count INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipient_chats (
  chat_id TEXT PRIMARY KEY,
  title TEXT,
  chat_type TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  allowed_accounts_json TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sent_media (
  tweet_id TEXT NOT NULL,
  media_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  account_key TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tweet_id, media_id, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_sent_media_account ON sent_media (account_key);
CREATE INDEX IF NOT EXISTS idx_sent_media_created ON sent_media (created_at);

CREATE TABLE IF NOT EXISTS retry_queue (
  tweet_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error_code TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dead_letter (
  tweet_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  retry_count INTEGER NOT NULL,
  last_error_code TEXT,
  last_error TEXT,
  failed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backfill_jobs (
  job_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  username TEXT NOT NULL,
  requested_count INTEGER NOT NULL,
  delivered_count INTEGER NOT NULL DEFAULT 0,
  cursor TEXT,
  status TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS poll_runs (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  accounts_total INTEGER NOT NULL DEFAULT 0,
  failed_accounts_json TEXT NOT NULL DEFAULT '[]',
  fetched INTEGER NOT NULL DEFAULT 0,
  delivered INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  deferred INTEGER NOT NULL DEFAULT 0,
  subrequests_used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  run_id TEXT,
  component TEXT NOT NULL,
  account_key TEXT,
  tweet_id TEXT,
  chat_id TEXT,
  error_code TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_error_logs_ts ON error_logs (ts);
CREATE INDEX IF NOT EXISTS idx_error_logs_account ON error_logs (account_key);

CREATE TABLE IF NOT EXISTS poll_locks (
  lock_name TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  source TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_cooldowns (
  alert_key TEXT PRIMARY KEY,
  last_sent_at TEXT NOT NULL
);
