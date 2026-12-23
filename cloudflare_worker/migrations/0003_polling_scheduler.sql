-- tw-to-tg D1 migration v0.9.0: Centralized Polling Scheduler (Global + Fixed)

ALTER TABLE accounts ADD COLUMN poll_mode TEXT NOT NULL DEFAULT 'global';
ALTER TABLE accounts ADD COLUMN poll_interval_sec INTEGER;
ALTER TABLE accounts ADD COLUMN next_scheduled_poll_at TEXT;
ALTER TABLE accounts ADD COLUMN last_new_tweet_at TEXT;

CREATE INDEX IF NOT EXISTS idx_accounts_next_sched
  ON accounts (is_monitored, status, next_scheduled_poll_at);
