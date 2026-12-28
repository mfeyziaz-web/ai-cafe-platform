-- Durable Telegram delivery intents for AICafeBot.
-- Keep message bodies and Telegram chat IDs outside this table.
-- Apply only to the dedicated AICafeBot staging D1 until separately reviewed.

CREATE TABLE telegram_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('telegram_message')),
  recipient_user_id TEXT NOT NULL,
  template_key TEXT NOT NULL
    CHECK (length(template_key) BETWEEN 1 AND 80),
  payload_ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
  attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (attempt_count >= 0),
  next_attempt_at TEXT,
  lease_token TEXT,
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT,
  telegram_message_id TEXT,
  error_code TEXT
    CHECK (error_code IS NULL OR (
      length(error_code) BETWEEN 1 AND 64
      AND error_code GLOB '[a-z]*'
      AND error_code NOT GLOB '*[^a-z0-9_]*'
    ))
);

CREATE INDEX idx_telegram_outbox_pending_due
  ON telegram_outbox(status, next_attempt_at, created_at);

CREATE INDEX idx_telegram_outbox_expired_lease
  ON telegram_outbox(status, lease_expires_at);

CREATE INDEX idx_telegram_outbox_recipient
  ON telegram_outbox(recipient_user_id, created_at);
