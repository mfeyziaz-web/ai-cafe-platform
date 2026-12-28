import {
  claimNextOutboxMessage,
  failOutboxMessage,
  markOutboxSent,
  markOutboxUnknown,
  retryOutboxMessage,
  type ClaimedOutboxMessage,
} from "./outbox";
import { renderTelegramTemplate, type RenderedTelegramMessage } from "./telegram-message-templates";

export type TelegramTransportResult =
  | { status: "sent"; messageId: string }
  | { status: "retryable_failure"; errorCode: string }
  | { status: "permanent_failure"; errorCode: string }
  | { status: "unknown"; errorCode: string };

export interface TelegramTransport {
  send(input: { chatId: string; message: RenderedTelegramMessage }): Promise<TelegramTransportResult>;
}

function isTelegramTransportResult(value: unknown): value is TelegramTransportResult {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;

  if (candidate.status === "sent") {
    return typeof candidate.messageId === "string" && candidate.messageId.length > 0;
  }
  if (
    candidate.status === "retryable_failure" ||
    candidate.status === "permanent_failure" ||
    candidate.status === "unknown"
  ) {
    return typeof candidate.errorCode === "string" &&
      /^[a-z][a-z0-9_]{0,63}$/.test(candidate.errorCode);
  }
  return false;
}

export interface OutboxDeliveryOptions {
  now?: () => string;
  retryDelayMs?: number;
  leaseDurationMs?: number;
  leaseToken?: string;
}

export type OutboxDeliveryResult =
  | { status: "idle" }
  | { status: "sent"; outboxId: string }
  | { status: "retry_scheduled"; outboxId: string; nextAttemptAt: string }
  | { status: "failed"; outboxId: string; errorCode: string }
  | { status: "unknown"; outboxId: string; errorCode: string }
  | { status: "lease_lost"; outboxId: string };

/**
 * Processes at most one outbox item using an explicitly injected transport.
 * There is intentionally no default Telegram transport and this module is not
 * wired to the Worker schedule. Callers must opt in by supplying a transport.
 */
export async function deliverNextOutboxMessage(
  db: D1Database,
  transport: TelegramTransport,
  options: OutboxDeliveryOptions = {},
): Promise<OutboxDeliveryResult> {
  const now = options.now?.() ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(now))) throw new Error("invalid_outbox_delivery_timestamp");
  const retryDelay = options.retryDelayMs ?? 30_000;
  if (!Number.isInteger(retryDelay) || retryDelay < 1_000 || retryDelay > 24 * 60 * 60_000) {
    throw new Error("invalid_outbox_retry_delay");
  }

  const claimed = await claimNextOutboxMessage(db, {
    now,
    leaseDurationMs: options.leaseDurationMs,
    leaseToken: options.leaseToken,
  });
  if (!claimed) return { status: "idle" };

  return deliverClaimed(db, claimed, transport, now, options);
}

async function deliverClaimed(
  db: D1Database,
  claimed: ClaimedOutboxMessage,
  transport: TelegramTransport,
  now: string,
  options: OutboxDeliveryOptions,
): Promise<OutboxDeliveryResult> {
  const fail = async (errorCode: string): Promise<OutboxDeliveryResult> => {
    const changed = await failOutboxMessage(db, claimed.id, claimed.lease_token, errorCode, { now });
    return changed
      ? { status: "failed", outboxId: claimed.id, errorCode }
      : { status: "lease_lost", outboxId: claimed.id };
  };

  const markUnknown = async (errorCode: string): Promise<OutboxDeliveryResult> => {
    const changed = await markOutboxUnknown(db, claimed.id, claimed.lease_token, errorCode, { now });
    return changed
      ? { status: "unknown", outboxId: claimed.id, errorCode }
      : { status: "lease_lost", outboxId: claimed.id };
  };

  const recipient = await db.prepare(
    "SELECT telegram_user_id FROM users WHERE id = ? AND status IN ('pending', 'active') LIMIT 1",
  ).bind(claimed.recipient_user_id).first<{ telegram_user_id: string }>();

  if (!recipient || !/^\d{1,32}$/.test(recipient.telegram_user_id)) {
    return fail("recipient_unavailable");
  }

  let message: RenderedTelegramMessage;
  try {
    message = renderTelegramTemplate(claimed.template_key, claimed.payload_ref);
  } catch {
    return fail("template_render_failed");
  }

  let result: unknown;
  try {
    result = await transport.send({ chatId: recipient.telegram_user_id, message });
  } catch {
    // A thrown network error may happen after Telegram accepted the message.
    // Mark unknown rather than retrying and risking a duplicate delivery.
    return markUnknown("transport_outcome_unknown");
  }

  // Runtime validation is required even with a TypeScript interface: adapters,
  // mocks, or external SDKs can violate the contract at runtime. An invalid
  // result cannot prove that delivery did not happen, so never retry it.
  if (!isTelegramTransportResult(result)) {
    return markUnknown("invalid_transport_result");
  }

  if (result.status === "sent") {
    // A malformed receipt cannot prove whether Telegram accepted the message.
    // Treat it as ambiguous; retrying could deliver a duplicate.
    if (!/^\d{1,32}$/.test(result.messageId)) {
      return markUnknown("invalid_delivery_receipt");
    }
    const changed = await markOutboxSent(
      db, claimed.id, claimed.lease_token, result.messageId, { now },
    );
    return changed
      ? { status: "sent", outboxId: claimed.id }
      : { status: "lease_lost", outboxId: claimed.id };
  }

  if (result.status === "permanent_failure") {
    return fail(safeErrorCode(result.errorCode));
  }

  if (result.status === "unknown") {
    return markUnknown(safeErrorCode(result.errorCode));
  }

  const retryDelay = options.retryDelayMs ?? 30_000;
  const nextAttemptAt = new Date(Date.parse(now) + retryDelay).toISOString();
  const changed = await retryOutboxMessage(
    db, claimed.id, claimed.lease_token, nextAttemptAt, safeErrorCode(result.errorCode), { now },
  );
  return changed
    ? { status: "retry_scheduled", outboxId: claimed.id, nextAttemptAt }
    : { status: "lease_lost", outboxId: claimed.id };
}

function safeErrorCode(value: string): string {
  return /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : "transport_error";
}
