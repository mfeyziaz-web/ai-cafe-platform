import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";

interface ParsedListCommand {
  telegramUserId: string;
}

function parseListCommand(update: Record<string, unknown>): ParsedListCommand | null {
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
  // No @botname suffix is accepted until it can be checked against this bot's
  // configured username. Otherwise a command addressed to another bot could
  // be processed here as an administrative command.
  if (chatRecord.type !== "private" || typeof senderId !== "number" ||
      !Number.isSafeInteger(senderId) || senderId < 1 ||
      chatRecord.id !== senderId || typeof record.text !== "string" ||
      record.text.trim() !== "/listunknown") return null;
  return { telegramUserId: String(senderId) };
}

/**
 * Creates a private, super-admin-only report containing at most 20 unknown
 * edit operation IDs and statuses. The payload and send intent are committed
 * atomically with Inbox completion; no Telegram API call occurs here.
 */
export function createListUnknownOutboxHandler(db: D1Database): InboxUpdateHandler {
  return async (update: Record<string, unknown>, context: InboxHandlerContext): Promise<InboxHandlerResult> => {
    const command = parseListCommand(update);
    if (!command) return { domainEffects: [] };

    const admin = await db.prepare(`
      SELECT u.id
      FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
      WHERE u.telegram_user_id = ? AND u.status = 'active'
      LIMIT 1
    `).bind(command.telegramUserId).first<{ id: string }>();
    if (!admin) return { domainEffects: [] };

    const rows = await db.prepare(`
      SELECT id, status
      FROM telegram_outbox_operations
      WHERE operation_type = 'edit_message' AND status = 'unknown'
      ORDER BY created_at, id
      LIMIT 20
    `).all<{ id: string; status: string }>();
    if (!rows.success) throw new Error("list_unknown_outbox_query_failed");
    const items = (rows.results ?? []).map((row) => ({ id: row.id, status: row.status }));
    const now = new Date().toISOString();
    const payloadRef = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const expiresAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();

    const payloadInsert = db.prepare(`
      INSERT INTO telegram_interactive_payloads (
        id, recipient_user_id, template_key, payload_json, created_at, expires_at
      )
      SELECT ?, u.id, 'specialist_category_menu.v1', ?, ?, ?
      FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
      WHERE u.id = ? AND u.telegram_user_id = ? AND u.status = 'active'
    `).bind(
      payloadRef,
      JSON.stringify({ kind: "admin_unknown_outbox_list.v1", items }),
      now,
      expiresAt,
      admin.id,
      command.telegramUserId,
    );

    const operationInsert = db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, recipient_user_id, template_key,
        payload_ref, telegram_message_id, callback_query_id, status,
        attempt_count, created_at, updated_at
      )
      SELECT ?, ?, 'send_message', u.id, 'admin_unknown_outbox_list.v1',
        ?, NULL, NULL, 'pending', 0, ?, ?
      FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
      WHERE u.id = ? AND u.telegram_user_id = ? AND u.status = 'active'
    `).bind(
      operationId,
      `admin_unknown_${context.updateId}`,
      payloadRef,
      now,
      now,
      admin.id,
      command.telegramUserId,
    );

    return { domainEffects: [payloadInsert, operationInsert] };
  };
}
