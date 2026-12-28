import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { deliverNextOutboxMessage } from "../src/outbox-delivery";

const db = (env as unknown as { DB: D1Database }).DB;
const userId = "outbox_delivery_user_01";
const telegramUserId = "840000001";
const outboxId = "outbox_delivery_msg_01";
const now = () => new Date().toISOString();

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM telegram_outbox WHERE id = ?").bind(outboxId).run();
  await db.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
}

async function seed(status = "pending"): Promise<void> {
  const timestamp = now();
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, locale, created_at, updated_at)
    VALUES (?, ?, 'Test User', ?, 'fa', ?, ?)
  `).bind(userId, telegramUserId, status, timestamp, timestamp).run();

  await db.prepare(`
    INSERT INTO telegram_outbox (
      id, idempotency_key, kind, recipient_user_id, template_key, payload_ref,
      status, attempt_count, created_at, updated_at
    ) VALUES (?, ?, 'telegram_message', ?, 'welcome.pending_registration',
      'welcome_payload_0123456789abcdef', 'pending', 0, ?, ?)
  `).bind(outboxId, "outbox_delivery_key_01", userId, timestamp, timestamp).run();
}

describe("D1 integration: guarded outbox delivery", () => {
  beforeEach(cleanup);

  it("sends a pending user's allow-listed welcome and marks it sent", async () => {
    await seed("pending");
    const send = vi.fn(async (_input: { chatId: string; message: { text: string } }) => ({ status: "sent" as const, messageId: "123456" }));

    const result = await deliverNextOutboxMessage(db, { send }, {
      now,
      leaseToken: "outbox_delivery_lease_01",
    });

    expect(result).toEqual({ status: "sent", outboxId });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].chatId).toBe(telegramUserId);
    expect(send.mock.calls[0][0].message.text).toContain("ثبت اولیه حساب شما");

    const row = await db.prepare(
      "SELECT status, telegram_message_id FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; telegram_message_id: string }>();
    expect(row).toEqual({ status: "sent", telegram_message_id: "123456" });
  });

  it("schedules a known transient failure for retry", async () => {
    await seed("active");
    const timestamp = now();
    const send = vi.fn(async () => ({
      status: "retryable_failure" as const,
      errorCode: "telegram_rate_limited",
    }));

    const result = await deliverNextOutboxMessage(db, { send }, {
      now: () => timestamp,
      retryDelayMs: 30_000,
      leaseToken: "outbox_delivery_lease_02",
    });

    expect(result.status).toBe("retry_scheduled");
    const row = await db.prepare(
      "SELECT status, error_code, next_attempt_at FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; error_code: string; next_attempt_at: string }>();
    expect(row?.status).toBe("pending");
    expect(row?.error_code).toBe("telegram_rate_limited");
    expect(Date.parse(row!.next_attempt_at)).toBe(Date.parse(timestamp) + 30_000);
  });

  it("marks thrown transport outcomes unknown rather than retrying", async () => {
    await seed("active");
    const send = vi.fn(async () => { throw new Error("network disconnected"); });

    const result = await deliverNextOutboxMessage(db, { send }, {
      now,
      leaseToken: "outbox_delivery_lease_03",
    });

    expect(result).toEqual({
      status: "unknown",
      outboxId,
      errorCode: "transport_outcome_unknown",
    });
    const row = await db.prepare(
      "SELECT status, error_code FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; error_code: string }>();
    expect(row).toEqual({ status: "unknown", error_code: "transport_outcome_unknown" });
  });

  it("does not call the transport for a missing or inactive recipient", async () => {
    await seed("suspended");
    const send = vi.fn(async () => ({ status: "sent" as const, messageId: "123456" }));

    const result = await deliverNextOutboxMessage(db, { send }, {
      now,
      leaseToken: "outbox_delivery_lease_04",
    });

    expect(result).toEqual({ status: "failed", outboxId, errorCode: "recipient_unavailable" });
    expect(send).not.toHaveBeenCalled();
  });

  it("marks malformed success receipts unknown instead of risking a duplicate", async () => {
    await seed("active");
    const send = vi.fn(async () => ({ status: "sent" as const, messageId: "not-a-telegram-message-id" }));

    const result = await deliverNextOutboxMessage(db, { send }, {
      now,
      leaseToken: "outbox_delivery_lease_05",
    });

    expect(result).toEqual({
      status: "unknown",
      outboxId,
      errorCode: "invalid_delivery_receipt",
    });
    const row = await db.prepare(
      "SELECT status, error_code, telegram_message_id FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; error_code: string; telegram_message_id: string | null }>();
    expect(row).toEqual({
      status: "unknown",
      error_code: "invalid_delivery_receipt",
      telegram_message_id: null,
    });
  });
});
