import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";

export type SpecialistCategoryCallback =
  | { status: "action"; action: "add" | "remove"; categoryId: string; telegramUserId: string }
  | { status: "page"; page: number; telegramUserId: string }
  | { status: "ignore" };

const SAFE_CATEGORY_ID = /^[a-zA-Z0-9_-]{8,48}$/;
const CALLBACK_PREFIX = "sc1:";

/**
 * Parses only callbacks from the user's own private chat. The Telegram user
 * identity is always taken from callback_query.from.id, never callback_data.
 * Callback data stays below Telegram's 64-byte limit.
 */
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
    return { status: "page", page: Number(parts[2]), telegramUserId: String(fromId) };
  }

  if (parts.length !== 3 || parts[0] !== "sc1" ||
      (parts[1] !== "add" && parts[1] !== "remove") ||
      !SAFE_CATEGORY_ID.test(parts[2])) {
    return { status: "ignore" };
  }

  return {
    status: "action",
    action: parts[1],
    categoryId: parts[2],
    telegramUserId: String(fromId),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts a validated private callback into one guarded D1 statement.
 * It performs no Telegram network calls and trusts no user/category ID from
 * outside the authenticated Telegram sender and validated callback payload.
 */
export function createSpecialistCategoryCallbackHandler(db: D1Database): InboxUpdateHandler {
  return async (update: Record<string, unknown>, _context: InboxHandlerContext): Promise<InboxHandlerResult> => {
    const parsed = parseSpecialistCategoryCallback(update);
    // Page callbacks are authenticated and validated here, but this stage
    // deliberately performs no Telegram edit/send operation.
    if (parsed.status !== "action") return { domainEffects: [] };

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

    return { domainEffects: [statement] };
  };
}
