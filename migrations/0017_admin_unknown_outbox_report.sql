-- Add a tightly scoped private send operation for server-owned admin reports.
-- Rebuild the constrained tables so existing edit/callback rows and payloads are preserved.
PRAGMA foreign_keys=OFF;
CREATE TABLE telegram_outbox_operations_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('edit_message', 'answer_callback_query', 'send_message')),
  recipient_user_id TEXT,
  template_key TEXT NOT NULL CHECK (length(template_key) BETWEEN 1 AND 80),
  payload_ref TEXT NOT NULL,
  telegram_message_id TEXT,
  callback_query_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT,
  error_code TEXT CHECK (error_code IS NULL OR (
    length(error_code) BETWEEN 1 AND 64 AND error_code GLOB '[a-z]*'
    AND error_code NOT GLOB '*[^a-z0-9_]*'
  )),
  CHECK (
    (operation_type = 'edit_message' AND recipient_user_id IS NOT NULL
      AND telegram_message_id IS NOT NULL AND length(telegram_message_id) BETWEEN 1 AND 32
      AND telegram_message_id NOT GLOB '*[^0-9]*' AND callback_query_id IS NULL)
    OR
    (operation_type = 'answer_callback_query' AND recipient_user_id IS NULL
      AND telegram_message_id IS NULL AND callback_query_id IS NOT NULL
      AND length(callback_query_id) BETWEEN 1 AND 256)
    OR
    (operation_type = 'send_message' AND recipient_user_id IS NOT NULL
      AND telegram_message_id IS NULL AND callback_query_id IS NULL)
  )
);
INSERT INTO telegram_outbox_operations_v2
SELECT * FROM telegram_outbox_operations;
DROP TABLE telegram_outbox_operations;
ALTER TABLE telegram_outbox_operations_v2 RENAME TO telegram_outbox_operations;
CREATE INDEX idx_telegram_outbox_operations_pending_due
  ON telegram_outbox_operations(status, next_attempt_at, created_at);
CREATE INDEX idx_telegram_outbox_operations_expired_lease
  ON telegram_outbox_operations(status, lease_expires_at);
CREATE INDEX idx_telegram_outbox_operations_recipient
  ON telegram_outbox_operations(recipient_user_id, created_at);

CREATE TABLE telegram_interactive_payloads_v2 (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_key TEXT NOT NULL CHECK (
    template_key IN ('specialist_category_menu.v1', 'admin_unknown_outbox_list.v1')
  ),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 32768),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (julianday(expires_at) > julianday(created_at))
);
INSERT INTO telegram_interactive_payloads_v2
SELECT * FROM telegram_interactive_payloads;
DROP TABLE telegram_interactive_payloads;
ALTER TABLE telegram_interactive_payloads_v2 RENAME TO telegram_interactive_payloads;
CREATE INDEX idx_telegram_interactive_payloads_expiry ON telegram_interactive_payloads(expires_at);
CREATE INDEX idx_telegram_interactive_payloads_recipient ON telegram_interactive_payloads(recipient_user_id, created_at);
PRAGMA foreign_keys=ON;
