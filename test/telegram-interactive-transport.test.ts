import { describe, expect, it, vi } from "vitest";
import { createTelegramInteractiveTransport } from "../src/telegram-interactive-transport";

const token = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";
const messageInput = {
  chatId: "123456789",
  messageId: "42",
  text: "دسته‌بندی‌ها",
  replyMarkup: {
    inline_keyboard: [[{ text: "مهندسی", callback_data: "sc1:add:category_01" }]],
  },
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Telegram interactive API transport", () => {
  it("sends an editMessageText request with the expected Telegram payload", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response({ ok: true, result: { message_id: 42 } }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    const result = await transport.editMessageText(messageInput);

    expect(result).toEqual({ status: "sent" });
    expect(fetcher).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${token}/editMessageText`,
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: "123456789",
          message_id: 42,
          text: "دسته‌بندی‌ها",
          reply_markup: messageInput.replyMarkup,
        }),
      }),
    );
  });

  it("sends a plain private admin report with a validated message receipt", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: true, result: { message_id: 501, chat: { id: 123456789 } } }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    expect(transport.sendMessage).toBeDefined();
    const result = await transport.sendMessage!({ chatId: "123456789", text: "Unknown outbox operations" });

    expect(result).toEqual({ status: "sent" });
    expect(fetcher).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${token}/sendMessage`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          chat_id: "123456789",
          text: "Unknown outbox operations",
          disable_web_page_preview: true,
        }),
      }),
    );
  });

  it("answers callback queries using only the callback query identifier", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response({ ok: true, result: true }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    const result = await transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" });

    expect(result).toEqual({ status: "sent" });
    const request = fetcher.mock.calls[0];
    expect(request[0]).toContain("/answerCallbackQuery");
    expect(JSON.parse(String(request[1]?.body))).toEqual({
      callback_query_id: "callback_query_123",
    });
  });

  it("classifies an explicit rate limit as retryable", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: false, error_code: 429, description: "Too Many Requests" }, 429));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" }))
      .resolves.toEqual({ status: "retryable_failure", errorCode: "telegram_rate_limited" });
  });

  it("classifies a definitive client rejection as permanent", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: false, error_code: 400, description: "Bad Request" }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" }))
      .resolves.toEqual({ status: "permanent_failure", errorCode: "telegram_rejected" });
  });

  it("treats server errors as unknown to avoid duplicate operations", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: false, error_code: 500, description: "Internal Server Error" }, 500));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" }))
      .resolves.toEqual({ status: "unknown", errorCode: "telegram_api_unavailable" });
  });

  it("treats network exceptions as ambiguous", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => { throw new Error("network timeout"); });
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" }))
      .resolves.toEqual({ status: "unknown", errorCode: "telegram_transport_unknown" });
  });

  it("rejects malformed success receipts as unknown", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response({ ok: true, result: { message_id: 41 } }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.editMessageText(messageInput))
      .resolves.toEqual({ status: "unknown", errorCode: "telegram_invalid_receipt" });
  });

  it("rejects invalid targets without making a network request", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response({ ok: true, result: true }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    await expect(transport.answerCallbackQuery({ callbackQueryId: "bad id" }))
      .resolves.toEqual({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not expose raw API descriptions or the token in result values", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: false, error_code: 400, description: `token ${token}` }));
    const transport = createTelegramInteractiveTransport({ botToken: token, fetcher });

    const result = await transport.answerCallbackQuery({ callbackQueryId: "callback_query_123" });

    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain("description");
  });

  it("rejects an empty bot token at construction", () => {
    expect(() => createTelegramInteractiveTransport({ botToken: "" }))
      .toThrow("invalid_telegram_bot_token");
  });
});
