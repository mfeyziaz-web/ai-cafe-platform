import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";

interface ParsedReviewCommand {
  operationId: string;
  decision: "confirmed_sent" | "confirmed_not_sent";
  reason: string;
  trustedTelegramUserId: string;
}

function parseReviewCommand(update: Record<string, unknown>): ParsedReviewCommand | null {
  const message = update.message;
  if (typeof message !== "object" || message === null || Array.isArray(message)) return null;
  const record = message as Record<string, unknown>;
  const chat = record.chat;
  const from = record.from;
  if (typeof chat !== "object" || chat === null || Array.isArray(chat) ||
      typeof from !== "object" || from === null || Array.isArray(from)) return null;
  const chatRecord = chat as Record<string, unknown>;
  const fromRecord = from as Record<string, unknown>;
  const senderId = fromRecord.id;
  if (chatRecord.type !== "private" || typeof senderId !== "number" ||
      !Number.isSafeInteger(senderId) || senderId < 1 ||
      chatRecord.id !== senderId || typeof record.text !== "string") return null;

  const match = /^\/reviewoutbox\s+([a-zA-Z0-9_-]{8,128})\s+(sent|not_sent)\s+([\s\S]{1,500})$/i.exec(record.text.trim());
  if (!match) return null;
  const reason = match[3].trim();
  if (!reason || reason.length > 500) return null;
  return {
    operationId: match[1],
    decision: match[2].toLowerCase() === "sent" ? "confirmed_sent" : "confirmed_not_sent",
    reason,
    trustedTelegramUserId: String(senderId),
  };
}

/**
 * Converts a private, secret-webhook-authenticated super-admin command into
 * guarded D1 statements. The caller commits these with inbox completion in
 * the same D1 batch. No Telegram API call is made here.
 *
 * Syntax: /reviewoutbox <operation_id> sent|not_sent <reason>
 */
export function createInteractiveOutboxReviewHandler(): InboxUpdateHandler {
  return async (update: Record<string, unknown>, _context: InboxHandlerContext): Promise<InboxHandlerResult> => {
    const command = parseReviewCommand(update);
    if (!command) return { domainEffects: [] };

    const now = new Date().toISOString();
    const nextStatus = command.decision === "confirmed_sent" ? "sent" : "failed";
    const action = command.decision === "confirmed_sent"
      ? "interactive_outbox_unknown_confirmed_sent"
      : "interactive_outbox_unknown_confirmed_not_sent";

    // Update first; the following audit INSERT can only observe the exact
    // resulting state. Both statements are committed with inbox completion.
    const updateOperation = (globalThis as unknown as { __reviewDb?: D1Database }).__reviewDb;
    if (!updateOperation) throw new Error("interactive_outbox_review_storage_unavailable");

    const updateStatement = updateOperation.prepare(`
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
      command.operationId, command.trustedTelegramUserId);

    const auditStatement = updateOperation.prepare(`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, reason, metadata_redacted, created_at
      )
      SELECT ?, u.id, ?, 'telegram_outbox_operation', o.id, ?, ?, ?
      FROM users u
      JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
      JOIN telegram_outbox_operations o ON o.id = ?
        AND o.operation_type = 'edit_message'
        AND o.status = ?
        AND o.updated_at = ?
        AND ((? = 'sent' AND o.error_code IS NULL) OR
             (? = 'failed' AND o.error_code = 'admin_confirmed_not_sent'))
      WHERE u.telegram_user_id = ? AND u.status = 'active'
    `).bind(
      `outbox_review_${crypto.randomUUID()}`, action, command.reason,
      JSON.stringify({ decision: command.decision }), now,
      command.operationId, nextStatus, now, nextStatus, nextStatus,
      command.trustedTelegramUserId,
    );

    return { domainEffects: [updateStatement, auditStatement] };
  };
}
