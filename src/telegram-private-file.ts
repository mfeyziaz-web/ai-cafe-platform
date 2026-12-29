/**
 * Extracts a single supported file reference from a private Telegram message.
 *
 * This module intentionally does not decide whether a file is a project,
 * portfolio, conversation, deliverable, or identity document. That decision
 * requires an explicit, persisted user flow and ownership context.
 */
export type TelegramPrivateFileKind = "document" | "photo";

export interface TelegramPrivateFileCandidate {
  kind: TelegramPrivateFileKind;
  ownerTelegramUserId: string;
  sourceChatId: string;
  sourceMessageId: string;
  telegramFileId: string;
  mimeType: string | null;
  fileSizeBytes: number | null;
}

export type TelegramPrivateFileClassification =
  | { status: "file_candidate"; candidate: TelegramPrivateFileCandidate }
  | { status: "not_a_private_file" }
  | { status: "unsupported_or_ambiguous_file" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function safeTelegramId(value: unknown): string | null {
  if (!positiveSafeInteger(value)) return null;
  return String(value);
}

function validFileId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}

function optionalFileSize(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  if (!positiveSafeInteger(value)) return undefined;
  return value;
}

/**
 * Only private messages sent by the same Telegram account as the private chat
 * are eligible. No file name, caption, MIME type, or content is used to infer
 * the archive destination or business purpose.
 */
export function classifyTelegramPrivateFileMessage(
  message: unknown,
): TelegramPrivateFileClassification {
  if (!isRecord(message) || !isRecord(message.chat) || !isRecord(message.from)) {
    return { status: "not_a_private_file" };
  }

  if (message.chat.type !== "private") {
    return { status: "not_a_private_file" };
  }

  const chatId = safeTelegramId(message.chat.id);
  const ownerId = safeTelegramId(message.from.id);
  const messageId = safeTelegramId(message.message_id);
  if (!chatId || !ownerId || chatId !== ownerId || !messageId) {
    return { status: "unsupported_or_ambiguous_file" };
  }

  const hasDocument = message.document !== undefined;
  const hasPhotos = message.photo !== undefined;
  if (Number(hasDocument) + Number(hasPhotos) !== 1) {
    return hasDocument || hasPhotos
      ? { status: "unsupported_or_ambiguous_file" }
      : { status: "not_a_private_file" };
  }

  let kind: TelegramPrivateFileKind;
  let file: Record<string, unknown>;

  if (hasDocument) {
    if (!isRecord(message.document)) {
      return { status: "unsupported_or_ambiguous_file" };
    }
    kind = "document";
    file = message.document;
  } else {
    if (!Array.isArray(message.photo) || message.photo.length === 0 ||
        !message.photo.every(isRecord)) {
      return { status: "unsupported_or_ambiguous_file" };
    }
    // Telegram photo sizes are ordered from smallest to largest.
    file = message.photo[message.photo.length - 1] as Record<string, unknown>;
    kind = "photo";
  }

  if (!validFileId(file.file_id)) {
    return { status: "unsupported_or_ambiguous_file" };
  }

  const fileSizeBytes = optionalFileSize(file.file_size);
  if (fileSizeBytes === undefined) {
    return { status: "unsupported_or_ambiguous_file" };
  }

  const mimeType = kind === "document" && typeof file.mime_type === "string"
    ? file.mime_type.slice(0, 127)
    : null;

  return {
    status: "file_candidate",
    candidate: {
      kind,
      ownerTelegramUserId: ownerId,
      sourceChatId: chatId,
      sourceMessageId: messageId,
      telegramFileId: file.file_id,
      mimeType,
      fileSizeBytes,
    },
  };
}
