-- Server-rendered, short-lived payloads for interactive Telegram edits.
-- Payloads are addressed only by opaque internal references; no raw user input
-- is accepted by the transport layer.
CREATE TABLE telegram_interactive_payloads (
  id TEXT PRIMARY KEY NOT NULL,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_key TEXT NOT NULL
    CHECK (template_key = 'specialist_category_menu.v1'),
  payload_json TEXT NOT NULL
    CHECK (json_valid(payload_json) AND length(payload_json) BETWEEN 2 AND 32768),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (julianday(expires_at) > julianday(created_at))
);

CREATE INDEX idx_telegram_interactive_payloads_expiry
  ON telegram_interactive_payloads(expires_at);

CREATE INDEX idx_telegram_interactive_payloads_recipient
  ON telegram_interactive_payloads(recipient_user_id, created_at);
