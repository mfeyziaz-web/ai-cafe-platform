export interface SubmitProjectForReviewInput {
  projectId: string;
  eventId: string;
  employerUserId: string;
  now?: string;
}

/**
 * Moves an eligible employer's private draft into the moderation queue.
 * Visibility remains hidden; this function never publishes or notifies.
 */
export async function submitProjectForReview(
  db: D1Database,
  input: SubmitProjectForReviewInput,
): Promise<{ projectId: string; status: "pending_review" }> {
  const safeId = /^[a-zA-Z0-9_-]{8,128}$/;
  if (!safeId.test(input.projectId) || !safeId.test(input.eventId) ||
      !safeId.test(input.employerUserId)) {
    throw new Error("invalid_project_reference");
  }

  const parsedNow = Date.parse(input.now ?? new Date().toISOString());
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_project_timestamp");
  const now = new Date(parsedNow).toISOString();

  // Insert the audit event only while the project is still an eligible draft.
  // D1 batch is transactional: the following guarded UPDATE and this INSERT
  // either both commit or neither commits.
  const event = db.prepare(`
    INSERT INTO project_events (
      id, project_id, actor_user_id, event_type,
      old_value_json, new_value_json, created_at
    )
    SELECT ?, p.id, p.employer_user_id, 'project_submitted_for_review',
      json_object('status', 'draft', 'visibility_status', 'hidden'),
      json_object('status', 'pending_review', 'visibility_status', 'hidden'), ?
    FROM projects p
    WHERE p.id = ?
      AND p.employer_user_id = ?
      AND p.status = 'draft'
      AND p.visibility_status = 'hidden'
      AND EXISTS (
        SELECT 1 FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role = 'employer'
        JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
        WHERE u.id = p.employer_user_id AND u.status = 'active'
      )
  `).bind(input.eventId, now, input.projectId, input.employerUserId);

  const update = db.prepare(`
    UPDATE projects
    SET status = 'pending_review', updated_at = ?
    WHERE id = ?
      AND employer_user_id = ?
      AND status = 'draft'
      AND visibility_status = 'hidden'
      AND EXISTS (
        SELECT 1 FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role = 'employer'
        JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
        WHERE u.id = projects.employer_user_id AND u.status = 'active'
      )
  `).bind(now, input.projectId, input.employerUserId);

  const results = await db.batch([event, update]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
    throw new Error("project_review_submission_not_authorized_or_conflict");
  }
  return { projectId: input.projectId, status: "pending_review" };
}
