import { describe, expect, it, vi } from "vitest";
import {
  deliverNextInteractiveOutboxOperation,
  type InteractiveTelegramTransport,
} from "../src/interactive-outbox-delivery";

const now = "2026-12-29T00:00:00.000Z";
const renderCategoryMenu = async () => ({
  text: "دسته‌بندی‌ها",
  replyMarkup: { inline_keyboard: [[{ text: "مهندسی", callback_data: "sc1:add:category_01" }]] },
});
const payload = {
  recipient_user_id: "specialist_user_01",
  template_key: "specialist_category_menu.v1",
  payload_json: JSON.stringify({ kind: "specialist_category_menu.v1", page: 0 }),
};

function database(operation: Record<string, unknown>, payloadOverride = payload) {
  const calls: string[] = [];
  const db = {
    prepare(sql: string) {
      calls.push(sql);
      return {
        bind(..._values: unknown[]) {
          return {
            async all() {
              if (sql.includes("RETURNING id, idempotency_key, operation_type")) {
                return { success: true, results: [operation] };
              }
              return { success: true, results: [] };
            },
            async first() {
              if (sql.includes("FROM telegram_interactive_payloads")) return payloadOverride;
              if (sql.includes("FROM users")) return { telegram_user_id: "123456789" };
              return null;
            },
            async run() {
              return { success: true, meta: { changes: 1 } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, calls };
}

function editOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "interactive_op_0001",
    idempotency_key: "interactive_key_0001",
    operation_type: "edit_message",
    recipient_user_id: "specialist_user_01",
    template_key: "specialist_category_menu.v1",
    payload_ref: "payload_ref_0001",
    telegram_message_id: "42",
    callback_query_id: null,
    attempt_count: 1,
    lease_token: "lease_token_00000001",
    lease_expires_at: "2026-12-29T00:01:00.000Z",
    ...overrides,
  };
}

function callbackOperation(overrides: Record<string, unknown> = {}) {
  return editOperation({
    operation_type: "answer_callback_query",
    recipient_user_id: null,
    template_key: "callback.ack.v1",
    telegram_message_id: null,
    callback_query_id: "callback_query_123",
    ...overrides,
  });
}

describe("interactive outbox delivery", () => {
  it("sends a bounded allow-listed unknown-operation report only to an active super-admin", async () => {
    const operation = editOperation({
      operation_type: "send_message",
      recipient_user_id: "specialist_user_01",
      template_key: "admin_unknown_outbox_list.v1",
      telegram_message_id: null,
    });
    const reportPayload = {
      template_key: "specialist_category_menu.v1",
      recipient_user_id: "specialist_user_01",
      payload_json: JSON.stringify({
        kind: "admin_unknown_outbox_list.v1",
        items: [{ id: "unknown_op_0001", status: "unknown" }],
      }),
    };
    const { db } = database(operation, reportPayload as typeof payload);
    const sendMessage = vi.fn(async (_input: { chatId: string; text: string }) => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText: vi.fn(async () => ({ status: "sent" as const })),
      sendMessage,
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now });

    expect(result).toEqual({ status: "sent", outboxId: "interactive_op_0001" });
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: "123456789",
      text: expect.stringContaining("unknown_op_0001 — unknown"),
    });
    expect(sendMessage.mock.calls[0][0].text).not.toContain("email");
  });

  it("edits only the recipient's own message using the stored allow-listed payload", async () => {
    const { db, calls } = database(editOperation());
    const editMessageText = vi.fn(async () => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText,
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({ status: "sent", outboxId: "interactive_op_0001" });
    expect(editMessageText).toHaveBeenCalledWith({
      chatId: "123456789",
      messageId: "42",
      text: "دسته‌بندی‌ها",
      replyMarkup: { inline_keyboard: [[{ text: "مهندسی", callback_data: "sc1:add:category_01" }]] },
    });
    const claimSql = calls.find((sql) => sql.includes("RETURNING id, idempotency_key, operation_type"));
    expect(claimSql).toContain("NOT EXISTS");
    expect(claimSql).toContain("earlier.status IN ('pending', 'sending', 'unknown')");
  });

  it("renders the menu through the fresh-state renderer after reading the payload specification", async () => {
    const { db } = database(editOperation(), {
      ...payload,
      payload_json: JSON.stringify({ kind: "specialist_category_menu.v1", page: 3 }),
    });
    const renderCategoryMenu = vi.fn(async (_db: D1Database, userId: string, page: number) => ({
      text: `fresh menu page ${page}`,
      replyMarkup: { inline_keyboard: [[{ text: userId, callback_data: "sc1:add:category_01" }]] },
    }));
    const editMessageText = vi.fn(async () => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText,
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, {
      now: () => now,
      renderCategoryMenu,
    });

    expect(result.status).toBe("sent");
    expect(renderCategoryMenu).toHaveBeenCalledWith(db, "specialist_user_01", 3);
    expect(editMessageText).toHaveBeenCalledWith(expect.objectContaining({ text: "fresh menu page 3" }));
  });

  it("rejects a payload belonging to a different user before transport", async () => {
    const { db } = database(editOperation(), { ...payload, recipient_user_id: "another_user_0001" });
    const editMessageText = vi.fn(async () => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText,
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({
      status: "failed",
      outboxId: "interactive_op_0001",
      errorCode: "interactive_target_invalid",
    });
    expect(editMessageText).not.toHaveBeenCalled();
  });

  it("marks thrown transport outcomes unknown rather than retrying", async () => {
    const { db } = database(editOperation());
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText: vi.fn(async () => { throw new Error("network timeout"); }),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({
      status: "unknown",
      outboxId: "interactive_op_0001",
      errorCode: "transport_outcome_unknown",
    });
  });

  it("retries a definitive transient failure with a bounded delay", async () => {
    const { db } = database(editOperation());
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery: vi.fn(async () => ({ status: "sent" as const })),
      editMessageText: vi.fn(async () => ({
        status: "retryable_failure" as const,
        errorCode: "telegram_busy",
      })),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, {
      now: () => now,
      retryDelayMs: 10_000,
      renderCategoryMenu,
    });

    expect(result).toEqual({
      status: "retry_scheduled",
      outboxId: "interactive_op_0001",
      nextAttemptAt: "2026-12-29T00:00:10.000Z",
    });
  });

  it("acknowledges callback queries without exposing a recipient chat address", async () => {
    const { db, calls } = database(callbackOperation());
    const answerCallbackQuery = vi.fn(async () => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery,
      editMessageText: vi.fn(async () => ({ status: "sent" as const })),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({ status: "sent", outboxId: "interactive_op_0001" });
    expect(answerCallbackQuery).toHaveBeenCalledWith({ callbackQueryId: "callback_query_123" });
    expect(calls.some((sql) => sql.includes("FROM telegram_interactive_payloads"))).toBe(false);
  });

  it("schedules a retry for a definitive transient callback acknowledgement failure", async () => {
    const { db } = database(callbackOperation());
    const answerCallbackQuery = vi.fn(async () => ({
      status: "retryable_failure" as const,
      errorCode: "telegram_busy",
    }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery,
      editMessageText: vi.fn(async () => ({ status: "sent" as const })),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, {
      now: () => now,
      retryDelayMs: 5_000,
      renderCategoryMenu,
    });

    expect(result).toEqual({
      status: "retry_scheduled",
      outboxId: "interactive_op_0001",
      nextAttemptAt: "2026-12-29T00:00:05.000Z",
    });
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
  });

  it("marks an ambiguous callback acknowledgement outcome unknown without retrying", async () => {
    const { db } = database(callbackOperation());
    const answerCallbackQuery = vi.fn(async () => {
      throw new Error("network timeout");
    });
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery,
      editMessageText: vi.fn(async () => ({ status: "sent" as const })),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({
      status: "unknown",
      outboxId: "interactive_op_0001",
      errorCode: "transport_outcome_unknown",
    });
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
  });

  it("rejects callback acknowledgements with an unexpected template before transport", async () => {
    const { db, calls } = database(callbackOperation({ template_key: "specialist_category_menu.v1" }));
    const answerCallbackQuery = vi.fn(async () => ({ status: "sent" as const }));
    const transport: InteractiveTelegramTransport = {
      answerCallbackQuery,
      editMessageText: vi.fn(async () => ({ status: "sent" as const })),
    };

    const result = await deliverNextInteractiveOutboxOperation(db, transport, { now: () => now, renderCategoryMenu });

    expect(result).toEqual({
      status: "failed",
      outboxId: "interactive_op_0001",
      errorCode: "interactive_target_invalid",
    });
    expect(answerCallbackQuery).not.toHaveBeenCalled();
    expect(calls.some((sql) => sql.includes("FROM telegram_interactive_payloads"))).toBe(false);
  });
});
