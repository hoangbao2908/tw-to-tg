-- tw-to-tg D1 migration v1.1.0: Pending Hydration Queue & Per-Provider Metrics

CREATE TABLE IF NOT EXISTS pending_tweets (
  tweet_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  username TEXT NOT NULL,
  source_provider TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  claimed_by TEXT,
  claimed_until TEXT,
  last_error_code TEXT,
  last_error TEXT,
  discovered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_next_retry
  ON pending_tweets (next_retry_at);

CREATE TABLE IF NOT EXISTS provider_metrics (
  provider_name TEXT PRIMARY KEY,
  total_requests INTEGER NOT NULL DEFAULT 0,
  success_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  empty_200_count INTEGER NOT NULL DEFAULT 0,
  bad_schema_count INTEGER NOT NULL DEFAULT 0,
  total_latency_ms INTEGER NOT NULL DEFAULT 0,
  last_success_at TEXT,
  last_failure_at TEXT,
  last_error_code TEXT,
  updated_at TEXT NOT NULL
);
