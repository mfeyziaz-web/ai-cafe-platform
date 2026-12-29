-- Schedule only definitive retryable archive failures (for example Telegram 429).
-- Existing jobs become immediately eligible; ambiguous outcomes remain unknown.
ALTER TABLE telegram_archive_transfer_jobs
  ADD COLUMN next_attempt_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
CREATE INDEX idx_archive_transfer_pending_due
  ON telegram_archive_transfer_jobs(status, next_attempt_at, created_at);
