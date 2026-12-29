import {
  claimNextInteractiveOutboxOperation,
  failInteractiveOutboxOperation,
  markInteractiveOutboxSent,
  markInteractiveOutboxUnknown,
  retryInteractiveOutboxOperation,
  type ClaimedInteractiveOutboxOperation,
} from "./interactive-outbox";
import { loadSpecialistCategoryMenu } from "./specialist-category-menu";

export interface InteractiveTelegramPayload {
  text: string;
  replyMarkup: {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
}

export type InteractiveTelegramTransportResult =
  | { status: "sent" }
  | { status: "retryable_failure"; errorCode: string }
  | { status: "permanent_failure"; errorCode: string }
  | { status: "unknown"; errorCode: string };

export interface InteractiveTelegramTransport {
  answerCallbackQuery(input: { callbackQueryId: string }): Promise<InteractiveTelegramTransportResult>;
  sendMessage?(input: { chatId: string; text: string }): Promise<InteractiveTelegramTransportResult>;
  editMessageText(input: {
    chatId: string;
    messageId: string;
    text: string;
    replyMarkup: InteractiveTelegramPayload["replyMarkup"];
  }): Promise<InteractiveTelegramTransportResult>;
}

export interface InteractiveOutboxDeliveryOptions {
  now?: () => string;
  retryDelayMs?: number;
  leaseDurationMs?: number;
  leaseToken?: string;
  maxAttempts?: number;
  renderCategoryMenu?: (
    db: D1Database,
    specialistUserId: string,
    page: number,
  ) => Promise<InteractiveTelegramPayload>;
}

export type InteractiveOutboxDeliveryResult =
  | { status: "idle" }
  | { status: "sent"; outboxId: string }
  | { status: "retry_scheduled"; outboxId: string; nextAttemptAt: string }
  | { status: "failed"; outboxId: string; errorCode: string }
  | { status: "unknown"; outboxId: string; errorCode: string }
  | { status: "lease_lost"; outboxId: string };

function validTransportResult(value: unknown): value is InteractiveTelegramTransportResult {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.status === "sent") return true;
  return (candidate.status === "retryable_failure" ||
    candidate.status === "permanent_failure" || candidate.status === "unknown") &&
    typeof candidate.errorCode === "string" &&
    /^[a-z][a-z0-9_]{0,63}$/.test(candidate.errorCode);
}

function safeErrorCode(value: string): string {
  return /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : "transport_error";
}

/**
 * Delivers one interactive operation through an injected transport.
 * The scheduled Worker reaches this function only after the explicit
 * activation gate accepts the feature flag and bot token. No transport
 * request is made by this module unless the caller invokes the delivery path.
 */
export async function deliverNextInteractiveOutboxOperation(
  db: D1Database,
  transport: InteractiveTelegramTransport,
  options: InteractiveOutboxDeliveryOptions = {},
): Promise<InteractiveOutboxDeliveryResult> {
  const now = options.now?.() ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new Error("invalid_interactive_delivery_timestamp");
  const retryDelay = options.retryDelayMs ?? 30_000;
  const maxAttempts = options.maxAttempts ?? 5;
  if (!Number.isInteger(retryDelay) || retryDelay < 1_000 || retryDelay > 24 * 60 * 60_000 ||
      !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new Error("invalid_interactive_delivery_options");
  }

  const claimed = await claimNextInteractiveOutboxOperation(db, {
    now,
    leaseDurationMs: options.leaseDurationMs,
    leaseToken: options.leaseToken,
  });
  if (!claimed) return { status: "idle" };
  return deliverClaimed(db, claimed, transport, now, retryDelay, maxAttempts, options);
}

async function deliverClaimed(
  db: D1Database,
  claimed: ClaimedInteractiveOutboxOperation,
  transport: InteractiveTelegramTransport,
  now: string,
  retryDelay: number,
  maxAttempts: number,
  options: InteractiveOutboxDeliveryOptions,
): Promise<InteractiveOutboxDeliveryResult> {
  const fail = async (code: string): Promise<InteractiveOutboxDeliveryResult> => {
    const errorCode = safeErrorCode(code);
    const changed = await failInteractiveOutboxOperation(db, claimed.id, claimed.lease_token, errorCode, { now });
    return changed ? { status: "failed", outboxId: claimed.id, errorCode } :
      { status: "lease_lost", outboxId: claimed.id };
  };
  const unknown = async (code: string): Promise<InteractiveOutboxDeliveryResult> => {
    const errorCode = safeErrorCode(code);
    const changed = await markInteractiveOutboxUnknown(db, claimed.id, claimed.lease_token, errorCode, { now });
    return changed ? { status: "unknown", outboxId: claimed.id, errorCode } :
      { status: "lease_lost", outboxId: claimed.id };
  };

  if (claimed.operation_type === "send_message") {
    if (claimed.template_key !== "admin_unknown_outbox_list.v1" ||
        !claimed.recipient_user_id || claimed.telegram_message_id !== null ||
        claimed.callback_query_id !== null) {
      return fail("interactive_target_invalid");
    }

    const payloadRow = await db.prepare(`
      SELECT recipient_user_id, payload_json
      FROM telegram_interactive_payloads
      WHERE id = ? AND template_key = 'specialist_category_menu.v1'
        AND julianday(expires_at) > julianday(?)
      LIMIT 1
    `).bind(claimed.payload_ref, now).first<{
      recipient_user_id: string;
      payload_json: string;
    }>();
    if (!payloadRow || payloadRow.recipient_user_id !== claimed.recipient_user_id) {
      return fail("interactive_payload_unavailable");
    }

    let messageText = "";
    try {
      const value: unknown = JSON.parse(payloadRow.payload_json);
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return fail("interactive_payload_invalid");
      }
      const data = value as Record<string, unknown>;
      if (data.kind !== "admin_unknown_outbox_list.v1" || !Array.isArray(data.items) ||
          data.items.length > 20 || !data.items.every((item) =>
            typeof item === "object" && item !== null && !Array.isArray(item) &&
            /^[a-zA-Z0-9_-]{8,128}$/.test(String((item as Record<string, unknown>).id ?? "")) &&
            String((item as Record<string, unknown>).status ?? "") === "unknown")) {
        return fail("interactive_payload_invalid");
      }
      const items = data.items as Array<{ id: string; status: string }>;
      messageText = items.length
        ? ["عملیات نامشخص Outbox:", ...items.map((item) => `• ${item.id} — ${item.status}`),
            "", "برای بررسی: /reviewoutbox <operation_id> sent|not_sent <reason>"].join("\\n")
        : "در حال حاضر عملیات نامشخصی در Outbox وجود ندارد.";
      if (messageText.length > 4096) return fail("interactive_payload_invalid");
    } catch {
      return fail("interactive_payload_invalid");
    }

    const recipient = await db.prepare(`
      SELECT u.telegram_user_id
      FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'super_admin'
      WHERE u.id = ? AND u.status = 'active'
      LIMIT 1
    `).bind(claimed.recipient_user_id).first<{ telegram_user_id: string }>();
    if (!recipient || !/^\\d{1,32}$/.test(recipient.telegram_user_id)) {
      return fail("recipient_unavailable");
    }
    if (!transport.sendMessage) return fail("transport_unavailable");

    let result: unknown;
    try {
      result = await transport.sendMessage({ chatId: recipient.telegram_user_id, text: messageText });
    } catch {
      return unknown("transport_outcome_unknown");
    }
    if (!validTransportResult(result)) return unknown("invalid_transport_result");
    if (result.status === "sent") {
      const changed = await markInteractiveOutboxSent(db, claimed.id, claimed.lease_token, { now });
      return changed ? { status: "sent", outboxId: claimed.id } :
        { status: "lease_lost", outboxId: claimed.id };
    }
    if (result.status === "unknown") return unknown(result.errorCode);
    if (result.status === "permanent_failure") return fail(result.errorCode);
    if (claimed.attempt_count >= maxAttempts) return fail("retry_limit_reached");

    const nextAttemptAt = new Date(Date.parse(now) + retryDelay).toISOString();
    const changed = await retryInteractiveOutboxOperation(
      db, claimed.id, claimed.lease_token, nextAttemptAt, safeErrorCode(result.errorCode), { now },
    );
    return changed ? { status: "retry_scheduled", outboxId: claimed.id, nextAttemptAt } :
      { status: "lease_lost", outboxId: claimed.id };
  }

  // Callback acknowledgements have no recipient-owned message payload.
  // Handle them before payload lookup; their allow-listed template is distinct.
  if (claimed.operation_type === "answer_callback_query") {
    if (claimed.template_key !== "callback.ack.v1" || !claimed.callback_query_id ||
        claimed.recipient_user_id !== null || claimed.telegram_message_id !== null) {
      return fail("interactive_target_invalid");
    }

    let result: unknown;
    try {
      result = await transport.answerCallbackQuery({ callbackQueryId: claimed.callback_query_id });
    } catch {
      return unknown("transport_outcome_unknown");
    }
    if (!validTransportResult(result)) return unknown("invalid_transport_result");
    if (result.status === "sent") {
      const changed = await markInteractiveOutboxSent(db, claimed.id, claimed.lease_token, { now });
      return changed ? { status: "sent", outboxId: claimed.id } :
        { status: "lease_lost", outboxId: claimed.id };
    }
    if (result.status === "unknown") return unknown(result.errorCode);
    if (result.status === "permanent_failure") return fail(result.errorCode);
    if (claimed.attempt_count >= maxAttempts) return fail("retry_limit_reached");

    const nextAttemptAt = new Date(Date.parse(now) + retryDelay).toISOString();
    const changed = await retryInteractiveOutboxOperation(
      db, claimed.id, claimed.lease_token, nextAttemptAt, safeErrorCode(result.errorCode), { now },
    );
    return changed ? { status: "retry_scheduled", outboxId: claimed.id, nextAttemptAt } :
      { status: "lease_lost", outboxId: claimed.id };
  }

  if (claimed.operation_type !== "edit_message" ||
      claimed.template_key !== "specialist_category_menu.v1") {
    return fail("interactive_target_invalid");
  }

  const payloadRow = await db.prepare(`
    SELECT recipient_user_id, template_key, payload_json
    FROM telegram_interactive_payloads
    WHERE id = ? AND julianday(expires_at) > julianday(?)
    LIMIT 1
  `).bind(claimed.payload_ref, now).first<{
    recipient_user_id: string;
    template_key: string;
    payload_json: string;
  }>();
  if (!payloadRow || payloadRow.template_key !== "specialist_category_menu.v1" ||
      claimed.template_key !== payloadRow.template_key) {
    return fail("interactive_payload_unavailable");
  }

  if (!claimed.recipient_user_id || !claimed.telegram_message_id ||
      claimed.callback_query_id !== null || payloadRow.recipient_user_id !== claimed.recipient_user_id) {
    return fail("interactive_target_invalid");
  }

  let page = 0;
  try {
    const spec: unknown = JSON.parse(payloadRow.payload_json);
    if (typeof spec !== "object" || spec === null || Array.isArray(spec) ||
        (spec as Record<string, unknown>).kind !== "specialist_category_menu.v1" ||
        !Number.isInteger((spec as Record<string, unknown>).page) ||
        ((spec as Record<string, unknown>).page as number) < 0 ||
        ((spec as Record<string, unknown>).page as number) > 99_999) {
      return fail("interactive_payload_invalid");
    }
    page = (spec as { page: number }).page;
  } catch {
    return fail("interactive_payload_invalid");
  }

  let payload: InteractiveTelegramPayload;
  try {
    const menu = await (options.renderCategoryMenu ?? (async (database, specialistUserId, requestedPage) => {
      const rendered = await loadSpecialistCategoryMenu(database, specialistUserId, requestedPage);
      return { text: rendered.text, replyMarkup: rendered.replyMarkup };
    }))(db, claimed.recipient_user_id, page);
    payload = { text: menu.text, replyMarkup: menu.replyMarkup };
  } catch {
    return fail("interactive_payload_invalid");
  }

  const recipient = await db.prepare(
    "SELECT telegram_user_id FROM users WHERE id = ? AND status = 'active' LIMIT 1",
  ).bind(claimed.recipient_user_id).first<{ telegram_user_id: string }>();
  if (!recipient || !/^\d{1,32}$/.test(recipient.telegram_user_id)) {
    return fail("recipient_unavailable");
  }

  let result: unknown;
  try {
    result = await transport.editMessageText({
      chatId: recipient.telegram_user_id,
      messageId: claimed.telegram_message_id,
      text: payload.text,
      replyMarkup: payload.replyMarkup,
    });
  } catch {
    return unknown("transport_outcome_unknown");
  }
  if (!validTransportResult(result)) return unknown("invalid_transport_result");
  if (result.status === "sent") {
    const changed = await markInteractiveOutboxSent(db, claimed.id, claimed.lease_token, { now });
    return changed ? { status: "sent", outboxId: claimed.id } :
      { status: "lease_lost", outboxId: claimed.id };
  }
  if (result.status === "unknown") return unknown(result.errorCode);
  if (result.status === "permanent_failure") return fail(result.errorCode);
  if (claimed.attempt_count >= maxAttempts) return fail("retry_limit_reached");

  const nextAttemptAt = new Date(Date.parse(now) + retryDelay).toISOString();
  const changed = await retryInteractiveOutboxOperation(
    db, claimed.id, claimed.lease_token, nextAttemptAt, safeErrorCode(result.errorCode), { now },
  );
  return changed ? { status: "retry_scheduled", outboxId: claimed.id, nextAttemptAt } :
    { status: "lease_lost", outboxId: claimed.id };
}
