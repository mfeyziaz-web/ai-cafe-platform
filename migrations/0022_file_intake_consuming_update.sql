-- Bind each consumed intake session to the exact Telegram update that consumed it.
-- This prevents a concurrently prepared handler from enqueueing a second file.
ALTER TABLE telegram_file_intake_sessions
  ADD COLUMN consumed_by_update_id TEXT;
CREATE UNIQUE INDEX idx_file_intake_consumed_update
  ON telegram_file_intake_sessions(consumed_by_update_id)
  WHERE consumed_by_update_id IS NOT NULL;
