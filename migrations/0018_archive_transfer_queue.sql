-- Durable, idempotent staging queue for copying Telegram messages into the two private archives.
-- Destination chat IDs remain runtime secrets; this table stores no file names or file contents.
CREATE TABLE telegram_archive_transfer_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  archive_destination TEXT NOT NULL CHECK (archive_destination IN ('project_archive', 'identity_archive')),
  archive_kind TEXT NOT NULL CHECK (archive_kind IN (
    'project_attachment', 'conversation_attachment', 'portfolio_sample',
    'project_deliverable', 'reference_file', 'identity_document'
  )),
  owner_user_id TEXT NOT NULL,
  identity_verification_id TEXT,
  source_chat_id TEXT NOT NULL CHECK (
    (
      (length(source_chat_id) BETWEEN 1 AND 32 AND source_chat_id NOT GLOB '*[^0-9]*')
      OR (length(source_chat_id) BETWEEN 2 AND 33
        AND substr(source_chat_id, 1, 1) = '-'
        AND substr(source_chat_id, 2) NOT GLOB '*[^0-9]*')
    )
  ),
  source_message_id TEXT NOT NULL CHECK (
    length(source_message_id) BETWEEN 1 AND 32 AND source_message_id NOT GLOB '*[^0-9]*'
  ),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  lease_token TEXT,
  lease_expires_at TEXT,
  destination_message_id TEXT,
  error_code TEXT CHECK (error_code IS NULL OR (
    length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9_]*'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (identity_verification_id, owner_user_id)
    REFERENCES identity_verifications(id, user_id) ON DELETE RESTRICT,
  CHECK (
    (archive_kind = 'identity_document'
      AND archive_destination = 'identity_archive'
      AND identity_verification_id IS NOT NULL)
    OR
    (archive_kind <> 'identity_document'
      AND archive_destination = 'project_archive'
      AND identity_verification_id IS NULL)
  ),
  CHECK (
    (status = 'sending' AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (status <> 'sending' AND lease_token IS NULL AND lease_expires_at IS NULL)
  ),
  CHECK (
    (status = 'sent' AND destination_message_id IS NOT NULL AND completed_at IS NOT NULL)
    OR
    (status <> 'sent' AND destination_message_id IS NULL AND completed_at IS NULL)
  )
);
CREATE INDEX idx_archive_transfer_pending
  ON telegram_archive_transfer_jobs(status, created_at);
CREATE INDEX idx_archive_transfer_owner
  ON telegram_archive_transfer_jobs(owner_user_id, created_at);
CREATE INDEX idx_archive_transfer_expired
  ON telegram_archive_transfer_jobs(status, lease_expires_at);
