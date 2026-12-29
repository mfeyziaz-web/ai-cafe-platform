import { describe, expect, it, vi } from "vitest";
import { createTelegramArchiveTransport } from "../src/telegram-archive-transport";

const token = "123456789:abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Telegram archive copy transport", () => {
  it("copies only the source message reference to the configured destination", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: true, result: { message_id: 901, chat: { id: -1001234567890 } } }));
    const transport = createTelegramArchiveTransport({ botToken: token, fetcher });

    await expect(transport.copyMessage({
      destinationChatId: "-1001234567890",
      sourceChatId: "123456789",
      sourceMessageId: "71",
    })).resolves.toEqual({ status: "sent", destinationMessageId: "901" });

    expect(fetcher).toHaveBeenCalledWith(
      `https://api.telegram.org/bot${token}/copyMessage`,
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: "-1001234567890",
          from_chat_id: "123456789",
          message_id: 71,
        }),
      }),
    );
  });

  it("rejects malformed source or destination references without a request", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      response({ ok: true, result: { message_id: 1 } }));
    const transport = createTelegramArchiveTransport({ botToken: token, fetcher });

    await expect(transport.copyMessage({
      destinationChatId: "not-a-chat",
      sourceChatId: "123456789",
      sourceMessageId: "71",
    })).resolves.toEqual({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
    expect(fetcher).not.toHaveBeenCalled();
  });


  it("rejects source message IDs that cannot be represented safely as Telegram numbers", async () => {
    const fetcher = vi.fn(async () => response({ ok: true, result: { message_id: 902 } }));
    const transport = createTelegramArchiveTransport({ botToken: token, fetcher });
    await expect(transport.copyMessage({
      destinationChatId: "-1001234567890",
      sourceChatId: "123456789",
      sourceMessageId: "9007199254740992",
    })).resolves.toEqual({ status: "permanent_failure", errorCode: "telegram_invalid_target" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("classifies rate limits as retryable and definitive client errors as permanent", async () => {
    const rateLimited = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => response({ ok: false, error_code: 429 }, 429)),
    });
    await expect(rateLimited.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    })).resolves.toEqual({ status: "retryable_failure", errorCode: "telegram_rate_limited" });

    const rejected = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => response({ ok: false, error_code: 400 }, 400)),
    });
    await expect(rejected.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    })).resolves.toEqual({ status: "permanent_failure", errorCode: "telegram_rejected" });
  });

  it("treats network errors, server errors, and malformed receipts as ambiguous", async () => {
    const network = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => { throw new Error("network timeout"); }),
    });
    await expect(network.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    })).resolves.toEqual({ status: "unknown", errorCode: "telegram_transport_unknown" });

    const server = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => response({ ok: false, error_code: 500 }, 500)),
    });
    await expect(server.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    })).resolves.toEqual({ status: "unknown", errorCode: "telegram_api_unavailable" });

    const malformed = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => response({ ok: true, result: { message_id: "901" } })),
    });
    await expect(malformed.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    })).resolves.toEqual({ status: "unknown", errorCode: "telegram_invalid_receipt" });
  });

  it("does not expose raw API descriptions or the token in returned errors", async () => {
    const transport = createTelegramArchiveTransport({
      botToken: token,
      fetcher: vi.fn(async () => response({
        ok: false, error_code: 400, description: `token ${token}`,
      }, 400)),
    });
    const result = await transport.copyMessage({
      destinationChatId: "-1001234567890", sourceChatId: "123456789", sourceMessageId: "71",
    });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain("description");
  });

  it("rejects an empty bot token at construction", () => {
    expect(() => createTelegramArchiveTransport({ botToken: "" }))
      .toThrow("invalid_telegram_bot_token");
  });
});
