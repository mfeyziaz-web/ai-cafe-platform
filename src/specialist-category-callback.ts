import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";
import { loadSpecialistCategoryMenu } from "./specialist-category-menu";
import { prepareInteractiveOutboxOperation } from "./interactive-outbox";

export type SpecialistCategoryCallback =
  | { status: "action"; action: "add" | "remove"; categoryId: string; telegramUserId: string; callbackQueryId: string; telegramMessageId: string }
  | {
      status: "page";
      page: number;
      telegramUserId: string;
      callbackQueryId: string;
      telegramMessageId: string;
    }
  | { status: "ignore" };

const SAFE_CATEGORY_ID = /^[a-zA-Z0-9_-]{8,48}$/;
const SAFE_CALLBACK_QUERY_ID = /^[\x21-\x7E]{1,256}$/;
const CALLBACK_PREFIX = "sc1:";

/** Parses callbacks only from the user's own private chat. */
export function parseSpecialistCategoryCallback(update: unknown): SpecialistCategoryCallback {
  if (!isRecord(update) || !isRecord(update.callback_query)) return { status: "ignore" };
  const query = update.callback_query;
  if (!isRecord(query.from) || !isRecord(query.message) || !isRecord(query.message.chat)) {
    return { status: "ignore" };
  }

  const fromId = query.from.id;
  const chat = query.message.chat;
  if (typeof fromId !== "number" || !Number.isSafeInteger(fromId) || fromId <= 0 ||
      typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) || chat.id !== fromId ||
      chat.type !== "private") {
    return { status: "ignore" };
  }

  if (typeof query.data !== "string" || query.data.length > 64 ||
      !query.data.startsWith(CALLBACK_PREFIX)) {
    return { status: "ignore" };
  }

  const parts = query.data.split(":");
  if (parts.length === 3 && parts[0] === "sc1" && parts[1] === "page" &&
      /^(0|[1-9][0-9]{0,4})$/.test(parts[2])) {
    if (typeof query.id !== "string" || !SAFE_CALLBACK_QUERY_ID.test(query.id) ||
        typeof query.message.message_id !== "number" ||
        !Number.isSafeInteger(query.message.message_id) || query.message.message_id <= 0) {
      return { status: "ignore" };
    }
    return {
      status: "page",
      page: Number(parts[2]),
      telegramUserId: String(fromId),
      callbackQueryId: query.id,
      telegramMessageId: String(query.message.message_id),
    };
  }

  if (parts.length !== 3 || parts[0] !== "sc1" ||
      (parts[1] !== "add" && parts[1] !== "remove") ||
      !SAFE_CATEGORY_ID.test(parts[2])) {
    return { status: "ignore" };
  }

  if (typeof query.id !== "string" || !SAFE_CALLBACK_QUERY_ID.test(query.id) ||
      typeof query.message.message_id !== "number" ||
      !Number.isSafeInteger(query.message.message_id) || query.message.message_id <= 0) {
    return { status: "ignore" };
  }

  return {
    status: "action",
    action: parts[1],
    categoryId: parts[2],
    telegramUserId: String(fromId),
    callbackQueryId: query.id,
    telegramMessageId: String(query.message.message_id),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts authenticated callbacks into D1 effects. Page navigation stores a
 * server-rendered, short-lived payload and two independent outbox intents in
 * the same atomic Inbox commit. It never calls Telegram.
 */
export function createSpecialistCategoryCallbackHandler(db: D1Database): InboxUpdateHandler {
  return async (update: Record<string, unknown>, context: InboxHandlerContext): Promise<InboxHandlerResult> => {
    const parsed = parseSpecialistCategoryCallback(update);
    if (parsed.status === "ignore") return { domainEffects: [] };

    if (parsed.status === "page") {
      const specialist = await db.prepare(`
        SELECT u.id
        FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
        WHERE u.telegram_user_id = ? AND u.status = 'active'
          AND EXISTS (
            SELECT 1 FROM identity_verifications v
            WHERE v.user_id = u.id AND v.status = 'approved'
          )
        LIMIT 1
      `).bind(parsed.telegramUserId).first<{ id: string }>();

      if (!specialist) return { domainEffects: [] };

      const menu = await loadSpecialistCategoryMenu(db, specialist.id, parsed.page);
      const payloadRef = crypto.randomUUID();
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.parse(now) + 15 * 60_000).toISOString();
      const payloadInsert = db.prepare(`
        INSERT INTO telegram_interactive_payloads (
          id, recipient_user_id, template_key, payload_json, created_at, expires_at
        ) VALUES (?, ?, 'specialist_category_menu.v1', ?, ?, ?)
      `).bind(
        payloadRef,
        specialist.id,
        JSON.stringify({ text: menu.text, replyMarkup: menu.replyMarkup }),
        now,
        expiresAt,
      );

      const ack = prepareInteractiveOutboxOperation(db, {
        id: crypto.randomUUID(),
        idempotencyKey: `sc1_ack_${context.updateId}`,
        operationType: "answer_callback_query",
        templateKey: "callback.ack.v1",
        payloadRef,
        callbackQueryId: parsed.callbackQueryId,
        createdAt: now,
      });
      const edit = prepareInteractiveOutboxOperation(db, {
        id: crypto.randomUUID(),
        idempotencyKey: `sc1_edit_${context.updateId}`,
        operationType: "edit_message",
        templateKey: "specialist_category_menu.v1",
        payloadRef,
        recipientUserId: specialist.id,
        telegramMessageId: parsed.telegramMessageId,
        createdAt: now,
      });
      return { domainEffects: [payloadInsert, ack, edit] };
    }

    const statement = parsed.action === "add"
      ? db.prepare(`
          INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at)
          SELECT u.id, c.id, ?
          FROM users u
          JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
          JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
          JOIN categories c ON c.id = ? AND c.is_active = 1
          WHERE u.telegram_user_id = ? AND u.status = 'active'
            AND (SELECT COUNT(*) FROM specialist_category_preferences existing
                 WHERE existing.specialist_user_id = u.id) < 50
          ON CONFLICT(specialist_user_id, category_id) DO NOTHING
        `).bind(new Date().toISOString(), parsed.categoryId, parsed.telegramUserId)
      : db.prepare(`
          DELETE FROM specialist_category_preferences
          WHERE category_id = ?
            AND specialist_user_id = (
              SELECT u.id FROM users u
              JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
              JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
              WHERE u.telegram_user_id = ? AND u.status = 'active'
              LIMIT 1
            )
        `).bind(parsed.categoryId, parsed.telegramUserId);

    const specialist = await db.prepare(`
      SELECT u.id
      FROM users u
      JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
      WHERE u.telegram_user_id = ? AND u.status = 'active'
        AND EXISTS (
          SELECT 1 FROM identity_verifications v
          WHERE v.user_id = u.id AND v.status = 'approved'
        )
      LIMIT 1
    `).bind(parsed.telegramUserId).first<{ id: string }>();
    if (!specialist) return { domainEffects: [] };

    const menu = await loadSpecialistCategoryMenu(db, specialist.id, 0, {
      action: parsed.action,
      categoryId: parsed.categoryId,
    });
    const now = new Date().toISOString();
    const payloadRef = crypto.randomUUID();
    const expiresAt = new Date(Date.parse(now) + 15 * 60_000).toISOString();
    const payloadInsert = db.prepare(`
      INSERT INTO telegram_interactive_payloads (
        id, recipient_user_id, template_key, payload_json, created_at, expires_at
      ) VALUES (?, ?, 'specialist_category_menu.v1', ?, ?, ?)
    `).bind(
      payloadRef,
      specialist.id,
      JSON.stringify({ text: menu.text, replyMarkup: menu.replyMarkup }),
      now,
      expiresAt,
    );
    const ack = prepareInteractiveOutboxOperation(db, {
      id: crypto.randomUUID(),
      idempotencyKey: `sc1_ack_${context.updateId}`,
      operationType: "answer_callback_query",
      templateKey: "callback.ack.v1",
      payloadRef,
      callbackQueryId: parsed.callbackQueryId,
      createdAt: now,
    });
    const edit = prepareInteractiveOutboxOperation(db, {
      id: crypto.randomUUID(),
      idempotencyKey: `sc1_edit_${context.updateId}`,
      operationType: "edit_message",
      templateKey: "specialist_category_menu.v1",
      payloadRef,
      recipientUserId: specialist.id,
      telegramMessageId: parsed.telegramMessageId,
      createdAt: now,
    });

    return { domainEffects: [statement, payloadInsert, ack, edit] };
  };
}
