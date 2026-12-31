-- Preserve the minimal source-file reference needed to create archive metadata
-- after a confirmed Telegram copy. Never store file names, captions, or contents.
ALTER TABLE telegram_archive_transfer_jobs
  ADD COLUMN source_telegram_file_id TEXT;
ALTER TABLE telegram_archive_transfer_jobs
  ADD COLUMN source_mime_type TEXT;
ALTER TABLE telegram_archive_transfer_jobs
  ADD COLUMN source_file_size_bytes INTEGER
    CHECK (source_file_size_bytes IS NULL OR source_file_size_bytes > 0);
