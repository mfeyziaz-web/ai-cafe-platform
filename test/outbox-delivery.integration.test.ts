import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { deliverNextOutboxMessage, type TelegramTransport } from "../src/outbox-delivery";
import { recoverExpiredOutboxBatch } from "../src/outbox";

const db = (env as unknown as { DB: D1Database }).DB;
const userId = "outbox_delivery_user_01";
const telegramUserId = "840000001";
const outboxId = "outbox_delivery_msg_01";
const now = () => new Date().toISOString();

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM telegram_outbox WHERE id = ?").bind(outboxId).run();
  await db.prepare("DELETE FROM telegram_outbox WHERE id LIKE ?").bind("outbox_expired_recovery_%").run();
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

  it("marks a malformed transport result unknown instead of crashing or retrying", async () => {
    await seed("active");
    const send = vi.fn(async () => null);
    const transport = { send } as unknown as TelegramTransport;

    const result = await deliverNextOutboxMessage(db, transport, {
      now,
      leaseToken: "outbox_delivery_lease_06",
    });

    expect(result).toEqual({
      status: "unknown",
      outboxId,
      errorCode: "invalid_transport_result",
    });
    expect(send).toHaveBeenCalledOnce();

    const row = await db.prepare(
      "SELECT status, error_code, next_attempt_at FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; error_code: string; next_attempt_at: string | null }>();
    expect(row).toEqual({
      status: "unknown",
      error_code: "invalid_transport_result",
      next_attempt_at: null,
    });
  });

  it("marks retryable failures with an empty error code unknown instead of retrying", async () => {
    await seed("active");
    const send = vi.fn(async () => ({
      status: "retryable_failure",
      errorCode: "",
    }));
    const transport = { send } as unknown as TelegramTransport;

    const result = await deliverNextOutboxMessage(db, transport, {
      now,
      leaseToken: "outbox_delivery_lease_07",
    });

    expect(result).toEqual({
      status: "unknown",
      outboxId,
      errorCode: "invalid_transport_result",
    });
    const row = await db.prepare(
      "SELECT status, error_code, next_attempt_at FROM telegram_outbox WHERE id = ?",
    ).bind(outboxId).first<{ status: string; error_code: string; next_attempt_at: string | null }>();
    expect(row).toEqual({
      status: "unknown",
      error_code: "invalid_transport_result",
      next_attempt_at: null,
    });
  });

  it("marks a sent receipt with an empty message id unknown", async () => {
    await seed("active");
    const send = vi.fn(async () => ({
      status: "sent",
      messageId: "",
    }));
    const transport = { send } as unknown as TelegramTransport;

    const result = await deliverNextOutboxMessage(db, transport, {
      now,
      leaseToken: "outbox_delivery_lease_08",
    });

    expect(result).toEqual({
      status: "unknown",
      outboxId,
      errorCode: "invalid_transport_result",
    });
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

  it("recovers expired leases in bounded batches without making them sendable", async () => {
    const timestamp = now();
    const base = Date.parse(timestamp);
    const rows = [
      { id: "outbox_expired_recovery_01", key: "outbox_expired_recovery_key_01", expires: new Date(base - 30_000).toISOString() },
      { id: "outbox_expired_recovery_02", key: "outbox_expired_recovery_key_02", expires: new Date(base - 20_000).toISOString() },
      { id: "outbox_expired_recovery_03", key: "outbox_expired_recovery_key_03", expires: new Date(base + 60_000).toISOString() },
    ];
    for (const row of rows) {
      await db.prepare("INSERT INTO telegram_outbox (id, idempotency_key, kind, recipient_user_id, template_key, payload_ref, status, attempt_count, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, 'telegram_message', 'outbox_recovery_user_01', 'welcome.pending_registration', 'welcome_payload_0123456789abcdef', 'sending', 1, 'outbox_recovery_lease_01', ?, ?, ?)").bind(row.id, row.key, row.expires, timestamp, timestamp).run();
    }

    expect(await recoverExpiredOutboxBatch(db, { now: timestamp, maxBatchSize: 1 })).toBe(1);
    const first = await db.prepare("SELECT status, error_code, lease_token, lease_expires_at, next_attempt_at FROM telegram_outbox WHERE id = ?").bind(rows[0].id).first();
    expect(first).toMatchObject({ status: "unknown", error_code: "delivery_lease_expired", lease_token: null, lease_expires_at: null, next_attempt_at: null });

    expect(await recoverExpiredOutboxBatch(db, { now: timestamp, maxBatchSize: 1 })).toBe(1);
    expect(await recoverExpiredOutboxBatch(db, { now: timestamp, maxBatchSize: 1 })).toBe(0);
    const future = await db.prepare("SELECT status, lease_token FROM telegram_outbox WHERE id = ?").bind(rows[2].id).first();
    expect(future).toMatchObject({ status: "sending", lease_token: "outbox_recovery_lease_01" });
  });
});
