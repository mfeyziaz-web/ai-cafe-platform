-- Tighten inbox completion fencing against the database's actual clock.
-- Keep this as a forward migration; migration 0005 may already exist in staging.

DROP TRIGGER IF EXISTS trg_telegram_inbox_completion_guard;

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
