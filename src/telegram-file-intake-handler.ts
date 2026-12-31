import { classifyTelegramPrivateFileMessage } from "./telegram-private-file";
import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";

/**
 * Converts a private file message into an atomic D1 transition:
 * awaiting_file -> consumed + archive transfer pending.
 * It never calls Telegram or guesses the purpose from file metadata.
 */
export function createTelegramFileIntakeHandler(db: D1Database): InboxUpdateHandler {
  return async (update: Record<string, unknown>, context: InboxHandlerContext): Promise<InboxHandlerResult> => {
    const classification = classifyTelegramPrivateFileMessage(update.message);
    if (classification.status !== "file_candidate") return { domainEffects: [] };
    const file = classification.candidate;

    const session = await db.prepare(`
      SELECT s.id, s.owner_user_id, s.archive_kind, s.identity_verification_id
      FROM telegram_file_intake_sessions s
      JOIN users u ON u.id = s.owner_user_id
      WHERE u.telegram_user_id = ? AND u.status = 'active'
        AND s.status = 'awaiting_file' AND s.expires_at > ?
      ORDER BY s.created_at DESC
      LIMIT 1
    `).bind(file.ownerTelegramUserId, context.receivedAt).first<{
      id: string;
      owner_user_id: string;
      archive_kind: "project_attachment" | "conversation_attachment" |
        "project_deliverable" | "reference_file" | "identity_document";
      identity_verification_id: string | null;
    }>();

    if (!session) return { domainEffects: [] };

    const completedAt = new Date(Date.parse(context.receivedAt)).toISOString();
    const jobId = `archive_job_${context.updateId}`;
    const idempotencyKey = `file_intake_${context.updateId}`;

    const consume = db.prepare(`
      UPDATE telegram_file_intake_sessions
      SET status = 'consumed', consumed_by_update_id = ?, completed_at = ?
      WHERE id = ? AND owner_user_id = ? AND status = 'awaiting_file'
        AND expires_at > ?
        AND EXISTS (
          SELECT 1 FROM users u
          WHERE u.id = telegram_file_intake_sessions.owner_user_id
            AND u.telegram_user_id = ? AND u.status = 'active'
        )
    `).bind(context.updateId, completedAt, session.id, session.owner_user_id,
      context.receivedAt, file.ownerTelegramUserId);

    const enqueue = db.prepare(`
      INSERT INTO telegram_archive_transfer_jobs (
        id, idempotency_key, archive_destination, archive_kind, owner_user_id,
        identity_verification_id, source_chat_id, source_message_id,
        source_telegram_file_id, source_mime_type, source_file_size_bytes,
        status, created_at, updated_at
      )
      SELECT ?, ?, ?, s.archive_kind, s.owner_user_id,
        s.identity_verification_id, ?, ?, ?, ?, ?, 'pending', ?, ?
      FROM telegram_file_intake_sessions s
      WHERE s.id = ? AND s.status = 'consumed' AND s.consumed_by_update_id = ? AND s.completed_at = ?
        AND s.owner_user_id = ?
      ON CONFLICT(idempotency_key) DO NOTHING
    `).bind(
      jobId, idempotencyKey,
      session.archive_kind === "identity_document" ? "identity_archive" : "project_archive",
      file.sourceChatId, file.sourceMessageId, file.telegramFileId,
      file.mimeType, file.fileSizeBytes, completedAt, completedAt,
      session.id, context.updateId, completedAt, session.owner_user_id,
    );

    return { domainEffects: [consume, enqueue] };
  };
}
