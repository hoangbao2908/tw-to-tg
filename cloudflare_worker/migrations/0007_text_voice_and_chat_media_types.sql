-- tw-to-tg D1 Migration 0007 (v1.2.0): Per-chat media types & tweet reply filter
-- Note: numbered 0007 because 0006_backfill_ux_and_notify.sql already exists on v1.1.3+

ALTER TABLE recipient_chats ADD COLUMN allowed_media_types TEXT;
ALTER TABLE accounts ADD COLUMN include_replies INTEGER;
