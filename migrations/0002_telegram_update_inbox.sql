-- Durable, idempotent inbox for authenticated Telegram webhook updates.
-- Payloads are retained for controlled processing; never log their contents.
CREATE TABLE telegram_update_inbox (
  update_id TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received', 'processing', 'completed', 'failed')),
  received_at TEXT NOT NULL,
  processed_at TEXT,
  error_code TEXT
);

CREATE INDEX idx_telegram_inbox_status_received
  ON telegram_update_inbox(status, received_at);
