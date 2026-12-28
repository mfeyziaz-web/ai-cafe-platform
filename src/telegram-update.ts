/**
 * Classifies the outer shape of a Telegram Update without copying message
 * content, user identifiers or arbitrary payload values into diagnostics.
 *
 * This is deliberately not a domain handler. A recognized update must not be
 * marked completed until its domain effect and any outbox records are durable.
 */
export type TelegramUpdateKind =
  | "message"
  | "edited_message"
  | "channel_post"
  | "edited_channel_post"
  | "business_connection"
  | "business_message"
  | "edited_business_message"
  | "deleted_business_messages"
  | "message_reaction"
  | "message_reaction_count"
  | "inline_query"
  | "chosen_inline_result"
  | "callback_query"
  | "shipping_query"
  | "pre_checkout_query"
  | "purchased_paid_media"
  | "poll"
  | "poll_answer"
  | "my_chat_member"
  | "chat_member"
  | "chat_join_request"
  | "chat_boost"
  | "removed_chat_boost";

export type TelegramUpdateClassification =
  | { status: "recognized"; updateId: number; kind: TelegramUpdateKind }
  | { status: "unsupported"; updateId: number }
  | { status: "malformed" };

const UPDATE_KINDS = new Set<TelegramUpdateKind>([
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
  "message_reaction",
  "message_reaction_count",
  "inline_query",
  "chosen_inline_result",
  "callback_query",
  "shipping_query",
  "pre_checkout_query",
  "purchased_paid_media",
  "poll",
  "poll_answer",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
  "chat_boost",
  "removed_chat_boost",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function classifyTelegramUpdate(value: unknown): TelegramUpdateClassification {
  if (!isRecord(value)) return { status: "malformed" };

  const updateId = value.update_id;
  if (
    typeof updateId !== "number" ||
    !Number.isSafeInteger(updateId) ||
    updateId < 0
  ) {
    return { status: "malformed" };
  }

  const eventKeys = Object.keys(value).filter((key) => key !== "update_id");
  if (eventKeys.length !== 1) return { status: "malformed" };

  const eventKey = eventKeys[0];
  if (!isRecord(value[eventKey])) return { status: "malformed" };

  if (!UPDATE_KINDS.has(eventKey as TelegramUpdateKind)) {
    return { status: "unsupported", updateId };
  }

  return {
    status: "recognized",
    updateId,
    kind: eventKey as TelegramUpdateKind,
  };
}
