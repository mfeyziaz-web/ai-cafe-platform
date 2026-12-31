export interface TelegramArchiveTransportOptions {
  botToken: string;
  fetcher?: typeof fetch;
}

export interface TelegramArchiveCopyInput {
  destinationChatId: string;
  sourceChatId: string;
  sourceMessageId: string;
}

export type TelegramArchiveCopyResult =
  | { status: "sent"; destinationMessageId: string }
  | { status: "retryable_failure"; errorCode: string }
  | { status: "permanent_failure"; errorCode: string }
  | { status: "unknown"; errorCode: string };

type TelegramApiResponse = {
  ok?: unknown;
  result?: unknown;
  error_code?: unknown;
};

const TOKEN_MAX_LENGTH = 256;
const CHAT_ID_PATTERN = /^-?\d{1,32}$/;
const MESSAGE_ID_PATTERN = /^\d{1,32}$/;

function validToken(token: string): boolean {
  return token.length > 0 && token.length <= TOKEN_MAX_LENGTH && !/\s/.test(token);
}

function safeTelegramErrorCode(value: unknown): string {
  if (typeof value !== "number" || !Number.isInteger(value)) return "telegram_api_error";
  if (value === 429) return "telegram_rate_limited";
  if (value >= 400 && value < 500) return "telegram_rejected";
  if (value >= 500 && value < 600) return "telegram_api_unavailable";
  return "telegram_api_error";
}

async function readResponse(response: Response): Promise<TelegramApiResponse | null> {
  try {
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as TelegramApiResponse;
  } catch {
    return null;
  }
}

/**
 * Injected Telegram copyMessage adapter. It performs no work until copyMessage
 * is explicitly called and never logs tokens, source content, or API bodies.
 */
export function createTelegramArchiveTransport(
  options: TelegramArchiveTransportOptions,
): {
  copyMessage(input: TelegramArchiveCopyInput): Promise<TelegramArchiveCopyResult>;
} {
  if (!validToken(options.botToken)) throw new Error("invalid_telegram_bot_token");
  const fetcher = options.fetcher ?? fetch;
  const endpoint = `https://api.telegram.org/bot${options.botToken}/copyMessage`;

  return {
    async copyMessage(input): Promise<TelegramArchiveCopyResult> {
      if (!CHAT_ID_PATTERN.test(input.destinationChatId) ||
          !CHAT_ID_PATTERN.test(input.sourceChatId) ||
          !MESSAGE_ID_PATTERN.test(input.sourceMessageId) ||
          !Number.isSafeInteger(Number(input.sourceMessageId)) ||
          Number(input.sourceMessageId) < 1) {
        return { status: "permanent_failure", errorCode: "telegram_invalid_target" };
      }

      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: input.destinationChatId,
            from_chat_id: input.sourceChatId,
            message_id: Number(input.sourceMessageId),
          }),
        });
      } catch {
        // Telegram may have copied the message before the connection failed.
        return { status: "unknown", errorCode: "telegram_transport_unknown" };
      }

      const data = await readResponse(response);
      if (!data) return { status: "unknown", errorCode: "telegram_invalid_response" };

      if (!response.ok || data.ok !== true) {
        const code = safeTelegramErrorCode(data.error_code ?? response.status);
        if (response.status === 429 || data.error_code === 429) {
          return { status: "retryable_failure", errorCode: "telegram_rate_limited" };
        }
        if (response.status >= 500 ||
            (typeof data.error_code === "number" && data.error_code >= 500)) {
          return { status: "unknown", errorCode: "telegram_api_unavailable" };
        }
        return { status: "permanent_failure", errorCode: code };
      }

      if (typeof data.result !== "object" || data.result === null ||
          Array.isArray(data.result)) {
        return { status: "unknown", errorCode: "telegram_invalid_receipt" };
      }
      const messageId = (data.result as Record<string, unknown>).message_id;
      if (typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId < 1) {
        return { status: "unknown", errorCode: "telegram_invalid_receipt" };
      }
      return { status: "sent", destinationMessageId: String(messageId) };
    },
  };
}
