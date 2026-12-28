-- Specialist notification budget preferences. No delivery side effects are introduced here.
CREATE TABLE specialist_notification_preferences (
  specialist_user_id TEXT PRIMARY KEY NOT NULL,
  min_budget INTEGER CHECK (min_budget IS NULL OR min_budget > 0),
  max_budget INTEGER CHECK (max_budget IS NULL OR max_budget > 0),
  currency TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (specialist_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CHECK (min_budget IS NULL OR max_budget IS NULL OR max_budget >= min_budget),
  CHECK ((min_budget IS NULL AND max_budget IS NULL AND currency IS NULL)
      OR ((min_budget IS NOT NULL OR max_budget IS NOT NULL) AND currency IS NOT NULL AND length(currency) = 3))
);
CREATE INDEX idx_specialist_notification_preferences_enabled
  ON specialist_notification_preferences(enabled, currency);
