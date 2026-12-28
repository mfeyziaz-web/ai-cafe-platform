-- Close UPDATE paths that could bypass participant and archive-link INSERT guards.
-- Identity archive remains structurally isolated from every project/conversation file link.

CREATE TRIGGER trg_proposal_negotiation_actor_update
BEFORE UPDATE OF proposal_id, requested_by_user_id ON proposal_negotiations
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

CREATE TRIGGER trg_proposal_version_actor_insert
BEFORE INSERT ON proposal_versions
WHEN NOT EXISTS (
  SELECT 1
  FROM proposals p
  JOIN projects pr ON pr.id = p.project_id
  WHERE p.id = NEW.proposal_id
    AND NEW.changed_by_user_id IN (p.specialist_user_id, pr.employer_user_id)
)
BEGIN
  SELECT RAISE(ABORT, 'proposal_version_actor_not_party');
END;

CREATE TRIGGER trg_proposal_version_actor_update
BEFORE UPDATE OF proposal_id, changed_by_user_id ON proposal_versions
WHEN NOT EXISTS (
  SELECT 1
  FROM proposals p
  JOIN projects pr ON pr.id = p.project_id
  WHERE p.id = NEW.proposal_id
    AND NEW.changed_by_user_id IN (p.specialist_user_id, pr.employer_user_id)
)
BEGIN
  SELECT RAISE(ABORT, 'proposal_version_actor_not_party');
END;

CREATE TRIGGER trg_conversation_message_sender_update
BEFORE UPDATE OF conversation_id, sender_user_id ON conversation_messages
WHEN NEW.sender_user_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM conversations c
   WHERE c.id = NEW.conversation_id
     AND NEW.sender_user_id IN (c.employer_user_id, c.specialist_user_id)
 )
BEGIN
  SELECT RAISE(ABORT, 'conversation_message_sender_not_party');
END;

CREATE TRIGGER trg_project_file_link_authorized_update
BEFORE UPDATE OF project_id, archive_file_id, uploaded_by_user_id, purpose ON project_file_links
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

CREATE TRIGGER trg_message_file_link_authorized_insert
BEFORE INSERT ON message_file_links
WHEN NOT EXISTS (
  SELECT 1
  FROM conversation_messages m
  JOIN telegram_project_archive_files f ON f.id = NEW.archive_file_id
  WHERE m.id = NEW.message_id
    AND m.sender_user_id = NEW.uploaded_by_user_id
    AND f.owner_user_id = NEW.uploaded_by_user_id
    AND f.archive_kind = 'conversation_attachment'
)
BEGIN
  SELECT RAISE(ABORT, 'message_file_link_not_authorized');
END;

CREATE TRIGGER trg_message_file_link_authorized_update
BEFORE UPDATE OF message_id, archive_file_id, uploaded_by_user_id ON message_file_links
WHEN NOT EXISTS (
  SELECT 1
  FROM conversation_messages m
  JOIN telegram_project_archive_files f ON f.id = NEW.archive_file_id
  WHERE m.id = NEW.message_id
    AND m.sender_user_id = NEW.uploaded_by_user_id
    AND f.owner_user_id = NEW.uploaded_by_user_id
    AND f.archive_kind = 'conversation_attachment'
)
BEGIN
  SELECT RAISE(ABORT, 'message_file_link_not_authorized');
END;
