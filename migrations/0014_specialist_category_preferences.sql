-- Specialists may opt into project categories. Selecting a parent category
-- includes projects in its descendant categories at notification-match time.
-- No preference rows preserves the current broad-notification behavior.
CREATE TABLE specialist_category_preferences (
  specialist_user_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (specialist_user_id, category_id),
  FOREIGN KEY (specialist_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
);

CREATE INDEX idx_specialist_category_preferences_category
  ON specialist_category_preferences(category_id, specialist_user_id);
