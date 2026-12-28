-- Require a live, matching inbox lease before a completed idempotency
-- marker can be inserted. This closes the zero-row UPDATE gap: SQLite triggers
-- cannot reject an UPDATE that matches no rows, so the marker insert itself
-- must prove that the inbox row and lease exist before domain effects commit.

ALTER TABLE processed_telegram_updates
  ADD COLUMN lease_token TEXT;

CREATE TRIGGER trg_processed_update_requires_valid_inbox_lease
BEFORE INSERT ON processed_telegram_updates
WHEN NEW.status = 'completed'
BEGIN
  SELECT CASE
    WHEN NEW.lease_token IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM telegram_update_inbox
        WHERE update_id = NEW.update_id
          AND status = 'processing'
          AND lease_token = NEW.lease_token
          AND lease_expires_at IS NOT NULL
          AND julianday(lease_expires_at) > julianday('now')
      )
    THEN RAISE(ABORT, 'processed_update_lease_guard_failed')
  END;
END;
