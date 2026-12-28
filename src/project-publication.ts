export interface PublishApprovedProjectInput {
  projectId: string;
  eventId: string;
  actorUserId: string;
  now?: string;
}

/**
 * Publishes a project only after an explicit approval decision.
 * This changes D1 visibility/status only; it does not post to Telegram
 * or send specialist notifications.
 */
export async function publishApprovedProject(
  db: D1Database,
  input: PublishApprovedProjectInput,
): Promise<{ projectId: string; status: "published"; visibility: "public" }> {
  const safeId = /^[a-zA-Z0-9_-]{8,128}$/;
  if (!safeId.test(input.projectId) || !safeId.test(input.eventId) ||
      !safeId.test(input.actorUserId)) {
    throw new Error("invalid_project_publication_reference");
  }

  const parsedNow = Date.parse(input.now ?? new Date().toISOString());
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_project_publication_timestamp");
  const now = new Date(parsedNow).toISOString();

  const eligible = `
    p.id = ?
    AND p.status = 'pending_review'
    AND p.visibility_status = 'hidden'
    AND EXISTS (
      SELECT 1 FROM project_moderation_decisions d
      WHERE d.project_id = p.id AND d.decision = 'approved'
    )
    AND EXISTS (
      SELECT 1 FROM users actor
      JOIN user_roles r ON r.user_id = actor.id
        AND r.role IN ('manager', 'super_admin')
      WHERE actor.id = ? AND actor.status = 'active'
    )
    AND EXISTS (
      SELECT 1 FROM users employer
      JOIN identity_verifications v ON v.user_id = employer.id
        AND v.status = 'approved'
      WHERE employer.id = p.employer_user_id AND employer.status = 'active'
    )
    AND EXISTS (
      SELECT 1 FROM categories c
      WHERE c.id = p.category_id AND c.is_active = 1
    )
  `;

  const event = db.prepare(`
    INSERT INTO project_events (
      id, project_id, actor_user_id, event_type,
      old_value_json, new_value_json, created_at
    )
    SELECT ?, p.id, ?, 'project_published',
      json_object('status', 'pending_review', 'visibility_status', 'hidden'),
      json_object('status', 'published', 'visibility_status', 'public'), ?
    FROM projects p
    WHERE ${eligible}
  `).bind(input.eventId, input.actorUserId, now, input.projectId, input.actorUserId);

  const update = db.prepare(`
    UPDATE projects AS p
    SET status = 'published', visibility_status = 'public',
        published_at = ?, updated_at = ?
    WHERE ${eligible}
  `).bind(now, now, input.projectId, input.actorUserId);

  let results: D1Result[];
  try {
    results = await db.batch([event, update]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE constraint failed: project_events.id")) {
      throw new Error("project_publication_not_authorized_or_conflict");
    }
    throw error;
  }
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
    throw new Error("project_publication_not_authorized_or_conflict");
  }

  return { projectId: input.projectId, status: "published", visibility: "public" };
}
