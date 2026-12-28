-- Add lease, retry scheduling and fencing metadata to the durable Telegram inbox.
-- No message content is copied into these operational columns.
-- Apply only to the dedicated AICafeBot staging D1 until separately reviewed.

ALTER TABLE telegram_update_inbox
  ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (attempt_count >= 0);

ALTER TABLE telegram_update_inbox
  ADD COLUMN lease_token TEXT;

ALTER TABLE telegram_update_inbox
  ADD COLUMN lease_expires_at TEXT;

ALTER TABLE telegram_update_inbox
  ADD COLUMN next_attempt_at TEXT;

ALTER TABLE telegram_update_inbox
  ADD COLUMN last_attempt_at TEXT;

CREATE INDEX idx_telegram_inbox_retry_due
  ON telegram_update_inbox(status, next_attempt_at, received_at);

CREATE INDEX idx_telegram_inbox_expired_lease
  ON telegram_update_inbox(status, lease_expires_at);
