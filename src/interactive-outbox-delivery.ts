import {
  claimNextInteractiveOutboxOperation,
  failInteractiveOutboxOperation,
  markInteractiveOutboxSent,
  markInteractiveOutboxUnknown,
  retryInteractiveOutboxOperation,
  type ClaimedInteractiveOutboxOperation,
} from "./interactive-outbox";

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

function parsePayload(value: unknown): InteractiveTelegramPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text !== "string" || record.text.length < 1 || record.text.length > 4096) return null;
  if (typeof record.replyMarkup !== "object" || record.replyMarkup === null ||
      Array.isArray(record.replyMarkup)) return null;
  const markup = record.replyMarkup as Record<string, unknown>;
  if (!Array.isArray(markup.inline_keyboard) || markup.inline_keyboard.length > 100) return null;
  const keyboard: InteractiveTelegramPayload["replyMarkup"]["inline_keyboard"] = [];
  for (const row of markup.inline_keyboard) {
    if (!Array.isArray(row) || row.length > 8) return null;
    const buttons: Array<{ text: string; callback_data: string }> = [];
    for (const button of row) {
      if (typeof button !== "object" || button === null || Array.isArray(button)) return null;
      const item = button as Record<string, unknown>;
      if (typeof item.text !== "string" || item.text.length < 1 || item.text.length > 64 ||
          typeof item.callback_data !== "string" ||
          new TextEncoder().encode(item.callback_data).byteLength > 64) return null;
      buttons.push({ text: item.text, callback_data: item.callback_data });
    }
    keyboard.push(buttons);
  }
  return { text: record.text, replyMarkup: { inline_keyboard: keyboard } };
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
  return deliverClaimed(db, claimed, transport, now, retryDelay, maxAttempts);
}

async function deliverClaimed(
  db: D1Database,
  claimed: ClaimedInteractiveOutboxOperation,
  transport: InteractiveTelegramTransport,
  now: string,
  retryDelay: number,
  maxAttempts: number,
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

  let payload: InteractiveTelegramPayload | null = null;
  try { payload = parsePayload(JSON.parse(payloadRow.payload_json)); } catch { payload = null; }
  if (!payload) return fail("interactive_payload_invalid");

  if (!claimed.recipient_user_id || !claimed.telegram_message_id ||
      claimed.callback_query_id !== null || payloadRow.recipient_user_id !== claimed.recipient_user_id) {
    return fail("interactive_target_invalid");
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
