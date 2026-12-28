-- Telegram archive metadata only. File bytes remain in two separate private Telegram destinations.
-- Never store document names, OCR text, identity numbers, or file contents in D1.
-- This migration is validated by local D1 CI; it is not applied remotely.

-- Required parent keys for ownership-consistent composite FKs below.
CREATE UNIQUE INDEX idx_identity_verifications_id_user
  ON identity_verifications(id, user_id);

CREATE TABLE telegram_project_archive_files (
  id TEXT PRIMARY KEY NOT NULL,
  archive_kind TEXT NOT NULL CHECK (archive_kind IN (
    'project_attachment',
    'conversation_attachment',
    'portfolio_sample',
    'project_deliverable',
    'reference_file'
  )),
  owner_user_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id TEXT NOT NULL,
  mime_type TEXT,
  file_size_bytes INTEGER CHECK (file_size_bytes IS NULL OR file_size_bytes > 0),
  availability_status TEXT NOT NULL DEFAULT 'available'
    CHECK (availability_status IN ('available', 'unavailable', 'pending_delete', 'deleted')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (telegram_message_id)
);

CREATE UNIQUE INDEX idx_project_archive_id_owner
  ON telegram_project_archive_files(id, owner_user_id);
CREATE INDEX idx_project_archive_owner_created
  ON telegram_project_archive_files(owner_user_id, created_at);
CREATE INDEX idx_project_archive_kind_status
  ON telegram_project_archive_files(archive_kind, availability_status, created_at);

CREATE TABLE telegram_identity_archive_files (
  id TEXT PRIMARY KEY NOT NULL,
  owner_user_id TEXT NOT NULL,
  identity_verification_id TEXT NOT NULL,
  telegram_file_id TEXT NOT NULL,
  telegram_message_id TEXT NOT NULL,
  mime_type TEXT,
  file_size_bytes INTEGER CHECK (file_size_bytes IS NULL OR file_size_bytes > 0),
  availability_status TEXT NOT NULL DEFAULT 'available'
    CHECK (availability_status IN ('available', 'unavailable', 'pending_delete', 'deleted')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (identity_verification_id, owner_user_id)
    REFERENCES identity_verifications(id, user_id) ON DELETE RESTRICT,
  UNIQUE (telegram_message_id)
);

CREATE INDEX idx_identity_archive_owner_created
  ON telegram_identity_archive_files(owner_user_id, created_at);
CREATE INDEX idx_identity_archive_verification
  ON telegram_identity_archive_files(identity_verification_id, created_at);
