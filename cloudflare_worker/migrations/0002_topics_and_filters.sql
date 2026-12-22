-- tw-to-tg D1 migration v0.8.0: Forum Topics, /sensitive, and per-account content filters

ALTER TABLE accounts ADD COLUMN sensitive_mode TEXT;
ALTER TABLE accounts ADD COLUMN media_types_override TEXT;
ALTER TABLE accounts ADD COLUMN include_reposts INTEGER;
ALTER TABLE accounts ADD COLUMN include_quotes INTEGER;
ALTER TABLE accounts ADD COLUMN keyword_allow_json TEXT;
ALTER TABLE accounts ADD COLUMN keyword_block_json TEXT;

ALTER TABLE recipient_chats ADD COLUMN thread_id INTEGER;
ALTER TABLE recipient_chats ADD COLUMN topic_title TEXT;

CREATE INDEX IF NOT EXISTS idx_poll_runs_started ON poll_runs (started_at);
