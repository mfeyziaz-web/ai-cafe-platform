-- Records an administrator's moderation decision without publishing approved projects.
-- Approved projects remain pending_review + hidden until a separately reviewed publish step.

CREATE TABLE project_moderation_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL UNIQUE,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reason_text TEXT,
  decided_by_user_id TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (decided_by_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CHECK (reason_text IS NULL OR length(reason_text) BETWEEN 1 AND 500)
);

CREATE INDEX idx_project_moderation_decisions_actor
  ON project_moderation_decisions(decided_by_user_id, decided_at);
