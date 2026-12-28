export type ProjectModerationDecision = "approved" | "rejected";

export interface DecideProjectModerationInput {
  projectId: string;
  decisionId: string;
  actorUserId: string;
  decision: ProjectModerationDecision;
  reason?: string;
  now?: string;
}

/**
 * Records an authorized manager's moderation decision.
 * Approval deliberately leaves the project pending_review and hidden;
 * public publication is a separate, explicit workflow.
 */
export async function decideProjectModeration(
  db: D1Database,
  input: DecideProjectModerationInput,
): Promise<{ projectId: string; decision: ProjectModerationDecision; status: "pending_review" | "rejected" }> {
  const safeId = /^[a-zA-Z0-9_-]{8,128}$/;
  if (!safeId.test(input.projectId) || !safeId.test(input.decisionId) ||
      !safeId.test(input.actorUserId)) {
    throw new Error("invalid_project_moderation_reference");
  }
  if (input.decision !== "approved" && input.decision !== "rejected") {
    throw new Error("invalid_project_moderation_decision");
  }
  const reason = input.reason?.trim() ?? "";
  if (input.decision === "rejected" && (reason.length < 1 || reason.length > 500)) {
    throw new Error("project_rejection_reason_required");
  }
  if (reason.length > 500) throw new Error("invalid_project_moderation_reason");

  const parsedNow = Date.parse(input.now ?? new Date().toISOString());
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_project_moderation_timestamp");
  const now = new Date(parsedNow).toISOString();
  const nextStatus = input.decision === "rejected" ? "rejected" : "pending_review";

  const decision = db.prepare(`
    INSERT INTO project_moderation_decisions (
      id, project_id, decision, reason_text, decided_by_user_id, decided_at
    )
    SELECT ?, p.id, ?, ?, u.id, ?
    FROM projects p
    JOIN users u ON u.id = ?
    JOIN user_roles r ON r.user_id = u.id AND r.role IN ('manager', 'super_admin')
    WHERE p.id = ?
      AND p.status = 'pending_review'
      AND p.visibility_status = 'hidden'
      AND u.status = 'active'
  `).bind(input.decisionId, input.decision, reason || null, now, input.actorUserId, input.projectId);

  const event = db.prepare(`
    INSERT INTO project_events (
      id, project_id, actor_user_id, event_type,
      old_value_json, new_value_json, reason_code, created_at
    )
    SELECT ?, p.id, ?, ?, 
      json_object('status', 'pending_review', 'visibility_status', 'hidden'),
      json_object('status', ?, 'visibility_status', 'hidden'),
      ?, ?
    FROM projects p
    JOIN users u ON u.id = ?
    JOIN user_roles r ON r.user_id = u.id AND r.role IN ('manager', 'super_admin')
    WHERE p.id = ? AND p.status = 'pending_review'
      AND p.visibility_status = 'hidden' AND u.status = 'active'
  `).bind(
    input.decisionId + "_event",
    input.actorUserId,
    input.decision === "approved" ? "project_moderation_approved" : "project_moderation_rejected",
    nextStatus,
    input.decision === "rejected" ? "admin_rejection" : null,
    now,
    input.actorUserId,
    input.projectId,
  );

  const update = db.prepare(`
    UPDATE projects
    SET status = ?, visibility_status = 'hidden', updated_at = ?
    WHERE id = ? AND status = 'pending_review' AND visibility_status = 'hidden'
      AND EXISTS (
        SELECT 1 FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role IN ('manager', 'super_admin')
        WHERE u.id = ? AND u.status = 'active'
      )
  `).bind(nextStatus, now, input.projectId, input.actorUserId);

  let results: D1Result[];
  try {
    results = await db.batch([decision, event, update]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE constraint failed: project_moderation_decisions.project_id") ||
        message.includes("UNIQUE constraint failed: project_moderation_decisions.id") ||
        message.includes("UNIQUE constraint failed: project_events.id")) {
      throw new Error("project_moderation_not_authorized_or_conflict");
    }
    throw error;
  }
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1 ||
      results[2]?.meta.changes !== 1) {
    throw new Error("project_moderation_not_authorized_or_conflict");
  }
  return { projectId: input.projectId, decision: input.decision, status: nextStatus };
}
