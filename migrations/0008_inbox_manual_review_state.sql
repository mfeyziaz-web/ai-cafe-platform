-- Add an explicit manager-review state without weakening lease fencing.
-- Rebuild the table because SQLite cannot alter an existing CHECK constraint.
--
-- The processed-update trigger references telegram_update_inbox. Drop it before
-- the rebuild and recreate the exact lease predicate after the new table exists.

DROP TRIGGER IF EXISTS trg_processed_update_requires_valid_inbox_lease;

CREATE TABLE telegram_update_inbox_new (
  update_id TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processing', 'completed', 'failed', 'needs_review')),
  received_at TEXT NOT NULL,
  processed_at TEXT,
  error_code TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (attempt_count >= 0),
  lease_token TEXT,
  lease_expires_at TEXT,
  next_attempt_at TEXT,
  last_attempt_at TEXT
);

INSERT INTO telegram_update_inbox_new (
  update_id, payload_json, status, received_at, processed_at, error_code,
  attempt_count, lease_token, lease_expires_at, next_attempt_at, last_attempt_at
)
SELECT
  update_id, payload_json, status, received_at, processed_at, error_code,
  attempt_count, lease_token, lease_expires_at, next_attempt_at, last_attempt_at
FROM telegram_update_inbox;

DROP TABLE telegram_update_inbox;
ALTER TABLE telegram_update_inbox_new RENAME TO telegram_update_inbox;

CREATE INDEX idx_telegram_inbox_status_received
  ON telegram_update_inbox(status, received_at);

CREATE INDEX idx_telegram_inbox_retry_due
  ON telegram_update_inbox(status, next_attempt_at, received_at);

CREATE INDEX idx_telegram_inbox_expired_lease
  ON telegram_update_inbox(status, lease_expires_at);

-- Recreate the database-clock completion guard after the inbox table rebuild.
CREATE TRIGGER trg_telegram_inbox_completion_guard
BEFORE UPDATE OF status ON telegram_update_inbox
WHEN NEW.status = 'completed'
BEGIN
  SELECT CASE
    WHEN OLD.status <> 'processing'
      OR OLD.lease_token IS NULL
      OR NEW.lease_token IS NULL
      OR NEW.lease_token <> OLD.lease_token
      OR OLD.lease_expires_at IS NULL
      OR NEW.processed_at IS NULL
      OR julianday(OLD.lease_expires_at) <= julianday('now')
      OR NOT EXISTS (
        SELECT 1
        FROM processed_telegram_updates
        WHERE update_id = OLD.update_id
          AND status = 'completed'
      )
    THEN RAISE(ABORT, 'inbox_completion_guard_failed')
  END;
END;

-- Restore the exact lease check from migration 0007.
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
