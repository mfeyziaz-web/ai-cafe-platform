-- Explicit, short-lived context for the next private Telegram file upload.
-- The purpose is selected by the user-facing flow, never inferred from file names/content.
CREATE TABLE telegram_file_intake_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  archive_kind TEXT NOT NULL CHECK (archive_kind IN (
    'project_attachment', 'conversation_attachment',
    'project_deliverable', 'reference_file', 'identity_document'
  )),
  project_id TEXT,
  conversation_id TEXT,
  identity_verification_id TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_file'
    CHECK (status IN ('awaiting_file', 'consumed', 'cancelled', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE RESTRICT,
  FOREIGN KEY (identity_verification_id, owner_user_id)
    REFERENCES identity_verifications(id, user_id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK (
    (archive_kind = 'identity_document'
      AND identity_verification_id IS NOT NULL
      AND project_id IS NULL AND conversation_id IS NULL)
    OR
    (archive_kind = 'conversation_attachment'
      AND conversation_id IS NOT NULL
      AND project_id IS NULL AND identity_verification_id IS NULL)
    OR
    (archive_kind IN ('project_attachment', 'project_deliverable', 'reference_file')
      AND project_id IS NOT NULL
      AND conversation_id IS NULL AND identity_verification_id IS NULL)
  ),
  CHECK (
    (status = 'consumed' AND completed_at IS NOT NULL)
    OR (status <> 'consumed' AND completed_at IS NULL)
  )
);
CREATE UNIQUE INDEX idx_telegram_file_intake_one_active_per_owner
  ON telegram_file_intake_sessions(owner_user_id)
  WHERE status = 'awaiting_file';
CREATE INDEX idx_telegram_file_intake_expiry
  ON telegram_file_intake_sessions(status, expires_at);

-- Enforce that the selected owner is actually allowed to attach to this context.
CREATE TRIGGER trg_telegram_file_intake_authorized
BEFORE INSERT ON telegram_file_intake_sessions
WHEN NOT (
  (NEW.archive_kind = 'identity_document' AND EXISTS (
    SELECT 1 FROM identity_verifications v
    WHERE v.id = NEW.identity_verification_id
      AND v.user_id = NEW.owner_user_id
      AND v.status IN ('pending', 'needs_more_info')
  ))
  OR
  (NEW.archive_kind = 'conversation_attachment' AND EXISTS (
    SELECT 1 FROM conversations c
    WHERE c.id = NEW.conversation_id AND c.status = 'open'
      AND NEW.owner_user_id IN (c.employer_user_id, c.specialist_user_id)
  ))
  OR
  (NEW.archive_kind IN ('project_attachment', 'project_deliverable', 'reference_file')
    AND EXISTS (
      SELECT 1 FROM projects p
      WHERE p.id = NEW.project_id
        AND (p.employer_user_id = NEW.owner_user_id OR EXISTS (
          SELECT 1 FROM proposals pr
          WHERE pr.project_id = p.id AND pr.specialist_user_id = NEW.owner_user_id
        ))
    ))
)
BEGIN
  SELECT RAISE(ABORT, 'telegram_file_intake_context_not_authorized');
END;
