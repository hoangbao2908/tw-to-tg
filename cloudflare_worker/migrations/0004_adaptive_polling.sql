-- tw-to-tg D1 migration v1.0.0: Adaptive Polling & Daily Account Analytics

ALTER TABLE accounts ADD COLUMN empty_polls_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN adaptive_interval_sec INTEGER;

CREATE TABLE IF NOT EXISTS account_daily_stats (
  account_key TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  polls_count INTEGER NOT NULL DEFAULT 0,
  empty_polls INTEGER NOT NULL DEFAULT 0,
  new_tweets INTEGER NOT NULL DEFAULT 0,
  media_delivered INTEGER NOT NULL DEFAULT 0,
  errors_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_key, day_utc)
);

CREATE INDEX IF NOT EXISTS idx_ads_day
  ON account_daily_stats (day_utc DESC);
