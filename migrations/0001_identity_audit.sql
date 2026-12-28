-- AICafeBot staging foundation: identity, authorization, idempotency and audit.
-- This migration is intended for the dedicated staging D1 only.

CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  telegram_user_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'suspended', 'anonymized')),
  locale TEXT NOT NULL DEFAULT 'fa',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_roles (
  user_id TEXT NOT NULL,
  role TEXT NOT NULL
    CHECK (role IN ('employer', 'specialist', 'manager', 'super_admin')),
  granted_by TEXT,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, role),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (granted_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE identity_verifications (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'needs_more_info')),
  country_code TEXT,
  document_metadata_ref TEXT,
  reviewed_by TEXT,
  review_reason TEXT,
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  reason TEXT,
  metadata_redacted TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE TABLE processed_telegram_updates (
  update_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'failed')),
  received_at TEXT NOT NULL,
  processed_at TEXT,
  error_code TEXT
);

CREATE TABLE idempotency_keys (
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  result_ref TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);

CREATE INDEX idx_users_status_created ON users(status, created_at);
CREATE INDEX idx_user_roles_role ON user_roles(role, user_id);
CREATE INDEX idx_identity_verifications_status ON identity_verifications(status, created_at);
CREATE INDEX idx_identity_verifications_user ON identity_verifications(user_id, created_at);
CREATE INDEX idx_audit_events_entity ON audit_events(entity_type, entity_id, created_at);
CREATE INDEX idx_audit_events_actor ON audit_events(actor_id, created_at);
CREATE INDEX idx_telegram_updates_status ON processed_telegram_updates(status, received_at);
