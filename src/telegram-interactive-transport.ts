import type {
  InteractiveTelegramPayload,
  InteractiveTelegramTransport,
  InteractiveTelegramTransportResult,
} from "./interactive-outbox-delivery";

export interface TelegramApiTransportOptions {
  botToken: string;
  fetcher?: typeof fetch;
}

type TelegramApiResponse = {
  ok?: unknown;
  result?: unknown;
  error_code?: unknown;
};

const TOKEN_MAX_LENGTH = 256;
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
 * Telegram Bot API adapter for interactive outbox operations.
 * It is constructed by the scheduled Worker only after the explicit
 * feature-flag and non-blank-token activation gate succeeds.
 * It never logs or returns the bot token or raw API body.
 */
export function createTelegramInteractiveTransport(
  options: TelegramApiTransportOptions,
): InteractiveTelegramTransport {
  if (!validToken(options.botToken)) throw new Error("invalid_telegram_bot_token");
  const fetcher = options.fetcher ?? fetch;
  const endpoint = (method: string) =>
    `https://api.telegram.org/bot${options.botToken}/${method}`;

  async function call(
    method: string,
    body: Record<string, unknown>,
    validateResult: (value: unknown) => boolean,
  ): Promise<InteractiveTelegramTransportResult> {
    let response: Response;
    try {
      response = await fetcher(endpoint(method), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      // A network exception cannot prove that Telegram did not process the call.
      return { status: "unknown", errorCode: "telegram_transport_unknown" };
    }

    const data = await readResponse(response);
    if (!data) {
      return { status: "unknown", errorCode: "telegram_invalid_response" };
    }

    if (!response.ok || data.ok !== true) {
      const code = safeTelegramErrorCode(data.error_code ?? response.status);
      if (response.status === 429 || data.error_code === 429) {
        return { status: "retryable_failure", errorCode: "telegram_rate_limited" };
      }
      if (response.status >= 500 || (typeof data.error_code === "number" && data.error_code >= 500)) {
        return { status: "unknown", errorCode: "telegram_api_unavailable" };
      }
      return { status: "permanent_failure", errorCode: code };
    }

    if (!validateResult(data.result)) {
      return { status: "unknown", errorCode: "telegram_invalid_receipt" };
    }
    return { status: "sent" };
  }

  return {
    answerCallbackQuery(input) {
      if (!input.callbackQueryId || input.callbackQueryId.length > 256 ||
          /[^\x21-\x7E]/.test(input.callbackQueryId)) {
        return Promise.resolve({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
      }
      return call(
        "answerCallbackQuery",
        { callback_query_id: input.callbackQueryId },
        (value) => value === true,
      );
    },

    sendMessage(input) {
      if (!MESSAGE_ID_PATTERN.test(input.chatId) ||
          typeof input.text !== "string" || input.text.length < 1 || input.text.length > 4096) {
        return Promise.resolve({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
      }
      return call(
        "sendMessage",
        { chat_id: input.chatId, text: input.text, disable_web_page_preview: true },
        (value) => typeof value === "object" && value !== null &&
          !Array.isArray(value) &&
          typeof (value as Record<string, unknown>).message_id === "number" &&
          Number.isSafeInteger((value as Record<string, unknown>).message_id) &&
          (value as Record<string, unknown>).message_id > 0,
      );
    },

    editMessageText(input) {
      if (!MESSAGE_ID_PATTERN.test(input.chatId) || !MESSAGE_ID_PATTERN.test(input.messageId) ||
          typeof input.text !== "string" || input.text.length < 1 || input.text.length > 4096 ||
          !input.replyMarkup || !Array.isArray(input.replyMarkup.inline_keyboard)) {
        return Promise.resolve({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
      }
      const payload: InteractiveTelegramPayload = {
        text: input.text,
        replyMarkup: input.replyMarkup,
      };
      return call(
        "editMessageText",
        {
          chat_id: input.chatId,
          message_id: Number(input.messageId),
          text: payload.text,
          reply_markup: payload.replyMarkup,
        },
        (value) => typeof value === "object" && value !== null &&
          !Array.isArray(value) &&
          typeof (value as Record<string, unknown>).message_id === "number" &&
          Number.isSafeInteger((value as Record<string, unknown>).message_id) &&
          (value as Record<string, unknown>).message_id === Number(input.messageId),
      );
    },
  };
}
