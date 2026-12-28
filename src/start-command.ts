export type StartCommandParseResult =
  | { status: "start"; updateId: string; telegramUserId: string }
  | { status: "ignore"; reason: "invalid_update" | "not_private" | "not_start_command" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts only the minimum trusted input needed by the first registration
 * step. It never trusts a display name, grants a role, or accepts group chats.
 */
export function parsePrivateStartCommand(update: unknown): StartCommandParseResult {
  if (!isRecord(update) ||
      typeof update.update_id !== "number" ||
      !Number.isSafeInteger(update.update_id) ||
      update.update_id < 0 ||
      !isRecord(update.message)) {
    return { status: "ignore", reason: "invalid_update" };
  }

  const message = update.message;
  if (!isRecord(message.chat) || message.chat.type !== "private") {
    return { status: "ignore", reason: "not_private" };
  }

  if (!isRecord(message.from) ||
      typeof message.from.id !== "number" ||
      !Number.isSafeInteger(message.from.id) ||
      message.from.id <= 0 ||
      typeof message.chat.id !== "number" ||
      !Number.isSafeInteger(message.chat.id) ||
      message.chat.id !== message.from.id) {
    return { status: "ignore", reason: "invalid_update" };
  }

  if (typeof message.text !== "string") {
    return { status: "ignore", reason: "not_start_command" };
  }

  const command = message.text.trim().split(/\\s+/, 1)[0].toLowerCase();
  if (command !== "/start" && command !== "/start@aicafebot") {
    return { status: "ignore", reason: "not_start_command" };
  }

  return {
    status: "start",
    updateId: String(update.update_id),
    telegramUserId: String(message.from.id),
  };
}
