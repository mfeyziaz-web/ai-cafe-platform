export type InteractiveOutboxReviewDecision = "confirmed_sent" | "confirmed_not_sent";

export interface ResolveInteractiveOutboxUnknownInput {
  operationId: string;
  trustedTelegramUserId: string;
  decision: InteractiveOutboxReviewDecision;
  reason: string;
  now?: string;
}

/**
 * Resolves one ambiguous edit only for an active super_admin identified by
 * the trusted actor ID extracted from a secret-validated Telegram webhook.
 * The state transition and audit event commit atomically. This function does
 * not send Telegram requests and never retries the ambiguous operation.
 */
export async function resolveInteractiveOutboxUnknown(
  db: D1Database,
  input: ResolveInteractiveOutboxUnknownInput,
): Promise<{ operationId: string; status: "sent" | "failed"; actorUserId: string }> {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(input.operationId) ||
      !/^\d{1,32}$/.test(input.trustedTelegramUserId)) {
    throw new Error("invalid_interactive_outbox_review_target");
  }
  if (input.decision !== "confirmed_sent" && input.decision !== "confirmed_not_sent") {
    throw new Error("invalid_interactive_outbox_review_decision");
  }
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw new Error("interactive_outbox_review_reason_required");
  }
  const parsedNow = Date.parse(input.now ?? new Date().toISOString());
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_interactive_outbox_review_timestamp");
  const now = new Date(parsedNow).toISOString();
  const nextStatus = input.decision === "confirmed_sent" ? "sent" : "failed";
  const action = input.decision === "confirmed_sent"
    ? "interactive_outbox_unknown_confirmed_sent"
    : "interactive_outbox_unknown_confirmed_not_sent";

  const update = db.prepare(`
    UPDATE telegram_outbox_operations
    SET status = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE NULL END,
        error_code = CASE WHEN ? = 'failed' THEN 'admin_confirmed_not_sent' ELSE NULL END,
        lease_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
        updated_at = ?
    WHERE id = ? AND operation_type = 'edit_message' AND status = 'unknown'
      AND EXISTS (
        SELECT 1 FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
        WHERE u.telegram_user_id = ? AND u.status = 'active'
      )
  `).bind(nextStatus, nextStatus, now, nextStatus, now,
    input.operationId, input.trustedTelegramUserId);

  const audit = db.prepare(`
    INSERT INTO audit_events (
      id, actor_id, action, entity_type, entity_id, reason, metadata_redacted, created_at
    )
    SELECT ?, u.id, ?, 'telegram_outbox_operation', ?, ?, ?, ?
    FROM users u
    JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
    JOIN telegram_outbox_operations o ON o.id = ?
      AND o.operation_type = 'edit_message' AND o.status = ?
    WHERE u.telegram_user_id = ? AND u.status = 'active'
  `).bind(
    `outbox_review_${crypto.randomUUID()}`, action, input.operationId, reason,
    JSON.stringify({ decision: input.decision }), now,
    input.operationId, nextStatus, input.trustedTelegramUserId,
  );

  const results = await db.batch([update, audit]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
    throw new Error("interactive_outbox_review_not_authorized_or_conflict");
  }

  const actor = await db.prepare(
    "SELECT id FROM users WHERE telegram_user_id = ? AND status = 'active' LIMIT 1",
  ).bind(input.trustedTelegramUserId).first<{ id: string }>();
  if (!actor) throw new Error("interactive_outbox_review_not_authorized_or_conflict");
  return { operationId: input.operationId, status: nextStatus, actorUserId: actor.id };
}
