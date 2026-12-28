-- First project/proposal/conversation domain schema.
-- This migration depends on 0001 identity tables and 0009 archive metadata.
-- All writes are intended for the dedicated AICafeBot staging D1 only.

CREATE TABLE categories (
  id TEXT PRIMARY KEY NOT NULL,
  parent_id TEXT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE RESTRICT
);

CREATE INDEX idx_categories_parent_active_sort
  ON categories(parent_id, is_active, sort_order);

CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  employer_user_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  expected_deliverables TEXT,
  additional_terms TEXT,
  budget_type TEXT NOT NULL CHECK (budget_type IN ('fixed', 'range', 'negotiable')),
  budget_fixed INTEGER,
  budget_min INTEGER,
  budget_max INTEGER,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_review', 'published', 'paused', 'cancelled', 'completed', 'rejected')),
  visibility_status TEXT NOT NULL DEFAULT 'public'
    CHECK (visibility_status IN ('public', 'hidden')),
  proposals_paused INTEGER NOT NULL DEFAULT 0 CHECK (proposals_paused IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  completed_at TEXT,
  FOREIGN KEY (employer_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT,
  UNIQUE (id, employer_user_id),
  CHECK (
    (budget_type = 'fixed' AND budget_fixed > 0 AND budget_min IS NULL AND budget_max IS NULL)
    OR
    (budget_type = 'range' AND budget_fixed IS NULL AND budget_min > 0 AND budget_max >= budget_min)
    OR
    (budget_type = 'negotiable' AND budget_fixed IS NULL AND budget_min IS NULL AND budget_max IS NULL)
  )
);

CREATE INDEX idx_projects_employer_status_created
  ON projects(employer_user_id, status, created_at);
CREATE INDEX idx_projects_discovery
  ON projects(status, visibility_status, category_id, published_at);

CREATE TABLE project_events (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  actor_user_id TEXT,
  event_type TEXT NOT NULL,
  old_value_json TEXT CHECK (old_value_json IS NULL OR json_valid(old_value_json)),
  new_value_json TEXT CHECK (new_value_json IS NULL OR json_valid(new_value_json)),
  reason_code TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE INDEX idx_project_events_project_created
  ON project_events(project_id, created_at);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  specialist_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'selected', 'withdrawn', 'expired', 'rejected', 'closed')),
  price_amount INTEGER NOT NULL CHECK (price_amount > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  estimated_duration_value INTEGER NOT NULL CHECK (estimated_duration_value > 0),
  estimated_duration_unit TEXT NOT NULL
    CHECK (estimated_duration_unit IN ('hour', 'day', 'week', 'month')),
  method_text TEXT,
  deliverables_text TEXT,
  additional_terms TEXT,
  valid_until TEXT,
  selected_at TEXT,
  withdrawn_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (specialist_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (project_id, specialist_user_id),
  UNIQUE (project_id, specialist_user_id, id)
);

CREATE INDEX idx_proposals_project_status_created
  ON proposals(project_id, status, created_at);
CREATE INDEX idx_proposals_specialist_status_expiry
  ON proposals(specialist_user_id, status, valid_until);

CREATE TABLE proposal_versions (
  id TEXT PRIMARY KEY NOT NULL,
  proposal_id TEXT NOT NULL,
  version_no INTEGER NOT NULL CHECK (version_no > 0),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  changed_by_user_id TEXT NOT NULL,
  change_reason_code TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (proposal_id) REFERENCES proposals(id) ON DELETE RESTRICT,
  FOREIGN KEY (changed_by_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (proposal_id, version_no)
);

CREATE INDEX idx_proposal_versions_proposal_version
  ON proposal_versions(proposal_id, version_no);

CREATE TABLE proposal_negotiations (
  id TEXT PRIMARY KEY NOT NULL,
  proposal_id TEXT NOT NULL,
  requested_by_user_id TEXT NOT NULL,
  change_type TEXT NOT NULL,
  request_json TEXT NOT NULL CHECK (json_valid(request_json)),
  response_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (response_status IN ('pending', 'accepted', 'rejected', 'counter_proposed', 'withdrawn')),
  created_at TEXT NOT NULL,
  responded_at TEXT,
  FOREIGN KEY (proposal_id) REFERENCES proposals(id) ON DELETE RESTRICT,
  FOREIGN KEY (requested_by_user_id) REFERENCES users(id) ON DELETE RESTRICT
);

CREATE INDEX idx_proposal_negotiations_proposal_created
  ON proposal_negotiations(proposal_id, created_at);

CREATE TRIGGER trg_proposal_negotiation_actor
BEFORE INSERT ON proposal_negotiations
WHEN NOT EXISTS (
  SELECT 1
  FROM proposals p
  JOIN projects pr ON pr.id = p.project_id
  WHERE p.id = NEW.proposal_id
    AND NEW.requested_by_user_id IN (p.specialist_user_id, pr.employer_user_id)
)
BEGIN
  SELECT RAISE(ABORT, 'proposal_negotiation_actor_not_party');
END;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  employer_user_id TEXT NOT NULL,
  specialist_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'closed', 'suspended')),
  reopened_by_admin_until TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, employer_user_id)
    REFERENCES projects(id, employer_user_id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, specialist_user_id)
    REFERENCES proposals(project_id, specialist_user_id) ON DELETE RESTRICT,
  UNIQUE (project_id, employer_user_id, specialist_user_id),
  UNIQUE (id, employer_user_id, specialist_user_id)
);

CREATE INDEX idx_conversations_project_status
  ON conversations(project_id, status, updated_at);
CREATE INDEX idx_conversations_specialist_status
  ON conversations(specialist_user_id, status, updated_at);

CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  sender_user_id TEXT,
  message_type TEXT NOT NULL CHECK (message_type IN ('text', 'system', 'file')),
  body_text TEXT,
  moderation_status TEXT NOT NULL DEFAULT 'visible'
    CHECK (moderation_status IN ('visible', 'reported', 'hidden')),
  created_at TEXT NOT NULL,
  edited_at TEXT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE RESTRICT,
  FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (id, sender_user_id),
  CHECK (message_type <> 'text' OR body_text IS NOT NULL)
);

CREATE INDEX idx_conversation_messages_conversation_created
  ON conversation_messages(conversation_id, created_at);

CREATE TRIGGER trg_conversation_message_sender
BEFORE INSERT ON conversation_messages
WHEN NEW.sender_user_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM conversations c
   WHERE c.id = NEW.conversation_id
     AND NEW.sender_user_id IN (c.employer_user_id, c.specialist_user_id)
 )
BEGIN
  SELECT RAISE(ABORT, 'conversation_message_sender_not_party');
END;

CREATE TABLE project_file_links (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL,
  archive_file_id TEXT NOT NULL,
  uploaded_by_user_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('reference', 'attachment', 'deliverable')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE RESTRICT,
  FOREIGN KEY (archive_file_id, uploaded_by_user_id)
    REFERENCES telegram_project_archive_files(id, owner_user_id) ON DELETE RESTRICT,
  UNIQUE (project_id, archive_file_id)
);

CREATE INDEX idx_project_file_links_project_created
  ON project_file_links(project_id, created_at);

CREATE TRIGGER trg_project_file_link_authorized
BEFORE INSERT ON project_file_links
WHEN NOT EXISTS (
  SELECT 1
  FROM projects p
  JOIN telegram_project_archive_files f ON f.id = NEW.archive_file_id
  WHERE p.id = NEW.project_id
    AND f.owner_user_id = NEW.uploaded_by_user_id
    AND (
      p.employer_user_id = NEW.uploaded_by_user_id
      OR EXISTS (
        SELECT 1 FROM proposals pr
        WHERE pr.project_id = p.id
          AND pr.specialist_user_id = NEW.uploaded_by_user_id
      )
    )
    AND (
      (NEW.purpose = 'reference' AND f.archive_kind IN ('reference_file', 'project_attachment'))
      OR (NEW.purpose = 'attachment' AND f.archive_kind IN ('project_attachment', 'conversation_attachment'))
      OR (NEW.purpose = 'deliverable' AND f.archive_kind = 'project_deliverable')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'project_file_link_not_authorized');
END;

CREATE TABLE message_file_links (
  id TEXT PRIMARY KEY NOT NULL,
  message_id TEXT NOT NULL,
  archive_file_id TEXT NOT NULL,
  uploaded_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (message_id, uploaded_by_user_id)
    REFERENCES conversation_messages(id, sender_user_id) ON DELETE RESTRICT,
  FOREIGN KEY (archive_file_id, uploaded_by_user_id)
    REFERENCES telegram_project_archive_files(id, owner_user_id) ON DELETE RESTRICT,
  UNIQUE (message_id, archive_file_id)
);

CREATE INDEX idx_message_file_links_message
  ON message_file_links(message_id);
