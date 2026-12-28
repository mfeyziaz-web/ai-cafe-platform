import type { InboxHandlerContext, InboxHandlerResult, InboxUpdateHandler } from "./inbox-processor";
import { parsePrivateStartCommand } from "./start-command";

export interface StartRegistrationOptions {
  now?: () => string;
}

function isValidTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

async function stableUserReference(telegramUserId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`aicafebot:user:${telegramUserId}`),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return hex;
}

/**
 * Builds only local D1 statements for a first-time private /start.
 * It never calls Telegram, trusts Telegram profile names, or grants roles.
 */
export function createStartRegistrationHandler(
  db: D1Database,
  options: StartRegistrationOptions = {},
): InboxUpdateHandler {
  return async (
    update: Record<string, unknown>,
    context: InboxHandlerContext,
  ): Promise<InboxHandlerResult> => {
    const parsed = parsePrivateStartCommand(update);
    if (parsed.status !== "start" || parsed.updateId !== context.updateId) {
      return { domainEffects: [] };
    }

    const existing = await db.prepare(
      "SELECT id, status FROM users WHERE telegram_user_id = ? LIMIT 1",
    ).bind(parsed.telegramUserId).first<{ id: string; status: string }>();

    // Existing, suspended, active, or anonymized accounts are never rewritten
    // or reactivated by /start. Their dedicated flows are separate work.
    if (existing) return { domainEffects: [] };

    const now = options.now?.() ?? new Date().toISOString();
    if (!isValidTimestamp(now)) throw new Error("invalid_registration_timestamp");

    const digest = await stableUserReference(parsed.telegramUserId);
    const userId = `user_${digest}`;
    const outboxId = `welcome_msg_${digest}`;
    const idempotencyKey = `welcome_${digest}`;
    const payloadRef = `welcome_payload_${digest}`;

    const createPendingUser = db.prepare(`
      INSERT INTO users (
        id, telegram_user_id, display_name, status, locale, created_at, updated_at
      )
      VALUES (?, ?, 'نام تکمیل‌نشده', 'pending', 'fa', ?, ?)
      ON CONFLICT(telegram_user_id) DO NOTHING
    `).bind(userId, parsed.telegramUserId, now, now);

    // Resolve the recipient from the persisted row inside the same atomic batch.
    // The unique idempotency key prevents duplicate welcome intents if two
    // different /start updates race for the same Telegram account.
    const enqueueWelcome = db.prepare(`
      INSERT INTO telegram_outbox (
        id, idempotency_key, kind, recipient_user_id, template_key,
        payload_ref, status, attempt_count, created_at, updated_at
      )
      SELECT ?, ?, 'telegram_message', id, 'welcome.pending_registration',
        ?, 'pending', 0, ?, ?
      FROM users
      WHERE telegram_user_id = ? AND status = 'pending'
      ON CONFLICT(idempotency_key) DO NOTHING
    `).bind(
      outboxId,
      idempotencyKey,
      payloadRef,
      now,
      now,
      parsed.telegramUserId,
    );

    return { domainEffects: [createPendingUser, enqueueWelcome] };
  };
}
