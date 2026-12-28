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

  const recipient = await db.prepare(
    "SELECT telegram_user_id FROM users WHERE id = ? AND status = 'active' LIMIT 1",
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

  let result: TelegramTransportResult;
  try {
    result = await transport.send({ chatId: recipient.telegram_user_id, message });
  } catch {
    // A thrown network error may happen after Telegram accepted the message.
    // Mark unknown rather than retrying and risking a duplicate delivery.
    const changed = await markOutboxUnknown(
      db, claimed.id, claimed.lease_token, "transport_outcome_unknown", { now },
    );
    return changed
      ? { status: "unknown", outboxId: claimed.id, errorCode: "transport_outcome_unknown" }
      : { status: "lease_lost", outboxId: claimed.id };
  }

  if (result.status === "sent") {
    const changed = await markOutboxSent(
      db, claimed.id, claimed.lease_token, result.messageId, { now },
    );
    return changed
      ? { status: "sent", outboxId: claimed.id }
      : { status: "lease_lost", outboxId: claimed.id };
  }

  if (result.status === "permanent_failure") {
    return fail(result.errorCode);
  }

  if (result.status === "unknown") {
    const changed = await markOutboxUnknown(
      db, claimed.id, claimed.lease_token, result.errorCode, { now },
    );
    return changed
      ? { status: "unknown", outboxId: claimed.id, errorCode: result.errorCode }
      : { status: "lease_lost", outboxId: claimed.id };
  }

  const delay = options.retryDelayMs ?? 30_000;
  if (!Number.isInteger(delay) || delay < 1_000 || delay > 24 * 60 * 60_000) {
    throw new Error("invalid_outbox_retry_delay");
  }
  const nextAttemptAt = new Date(Date.parse(now) + delay).toISOString();
  const changed = await retryOutboxMessage(
    db, claimed.id, claimed.lease_token, nextAttemptAt, result.errorCode, { now },
  );
  return changed
    ? { status: "retry_scheduled", outboxId: claimed.id, nextAttemptAt }
    : { status: "lease_lost", outboxId: claimed.id };
}
