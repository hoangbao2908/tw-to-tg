-- tw-to-tg D1 Migration 0006 (v1.1.3): Backfill UX metadata, force flag & completion notifications

ALTER TABLE backfill_jobs ADD COLUMN notify_chat_id TEXT;
ALTER TABLE backfill_jobs ADD COLUMN force_resend INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backfill_jobs ADD COLUMN skipped_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backfill_jobs ADD COLUMN completed_reason TEXT;
