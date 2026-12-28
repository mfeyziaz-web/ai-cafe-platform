import { describe, expect, it } from "vitest";
import {
  claimNextOutboxMessage,
  failOutboxMessage,
  markOutboxSent,
  markOutboxUnknown,
  markExpiredOutboxMessageUnknown,
  prepareOutboxMessage,
  retryOutboxMessage,
} from "../src/outbox";

function makeDb(options: {
  success?: boolean;
  changes?: number;
  rows?: Array<Record<string, unknown>>;
} = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...values: unknown[]) => ({
        all: async () => {
          calls.push({ sql, values });
          return { success: options.success ?? true, results: options.rows ?? [] };
        },
        run: async () => {
          calls.push({ sql, values });
          return {
            success: options.success ?? true,
            meta: { changes: options.changes ?? 0 },
          };
        },
      }),
    }),
  } as unknown as D1Database;
  return { db, calls };
}

const sample = {
  id: "outbox_msg_0001",
  idempotencyKey: "outbox_key_0001",
  recipientUserId: "user_ref_0001",
  templateKey: "project.proposal_received",
  payloadRef: "proposal_ref_0001",
  createdAt: "2026-12-28T13:00:00.000Z",
};

describe("Telegram outbox", () => {
  it("prepares a parameterized insert with internal references only", () => {
    const { db, calls } = makeDb();
    const statement = prepareOutboxMessage(db, sample);
    expect(statement).toBeDefined();
    expect(calls).toHaveLength(0);
  });

  it("rejects free-form template or payload values", () => {
    const { db } = makeDb();
    expect(() => prepareOutboxMessage(db, { ...sample, templateKey: "Send private message" }))
      .toThrow("invalid_outbox_template_key");
    expect(() => prepareOutboxMessage(db, { ...sample, payloadRef: "private message text" }))
      .toThrow("invalid_outbox_payload_ref");
  });

  it("claims a due row atomically and returns only internal references", async () => {
    const row = {
      id: sample.id,
      idempotency_key: sample.idempotencyKey,
      recipient_user_id: sample.recipientUserId,
      template_key: sample.templateKey,
      payload_ref: sample.payloadRef,
      attempt_count: 1,
      lease_token: "lease_token_123456789",
      lease_expires_at: "2026-12-28T13:01:00.000Z",
    };
    const { db, calls } = makeDb({ rows: [row] });
    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T13:00:00.000Z",
      leaseToken: "lease_token_123456789",
    })).resolves.toEqual(row);
    expect(calls[0].sql).toContain("UPDATE telegram_outbox");
    expect(calls[0].sql).toContain("RETURNING id, idempotency_key");
    expect(calls[0].values).toHaveLength(5);
  });

  it("returns null when no row is due", async () => {
    const { db } = makeDb();
    await expect(claimNextOutboxMessage(db)).resolves.toBeNull();
  });

  it("rejects invalid lease duration and token", async () => {
    const { db } = makeDb();
    await expect(claimNextOutboxMessage(db, { leaseDurationMs: 1 }))
      .rejects.toThrow("invalid_outbox_lease_duration");
    await expect(claimNextOutboxMessage(db, { leaseToken: "short" }))
      .rejects.toThrow("invalid_outbox_lease_token");
  });

  it("marks sent only for the current unexpired lease", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(markOutboxSent(
      db, sample.id, "lease_token_123456789", "123456",
      { now: "2026-12-28T13:00:30.000Z" },
    )).resolves.toBe(true);
    expect(calls[0].sql).toContain("lease_token = ?");
    expect(calls[0].sql).toContain("julianday(lease_expires_at) > julianday(?)");
  });

  it("fences stale lease holders", async () => {
    const { db } = makeDb({ changes: 0 });
    await expect(markOutboxSent(
      db, sample.id, "lease_token_123456789", "123456",
      { now: "2026-12-28T13:02:00.000Z" },
    )).resolves.toBe(false);
  });

  it("schedules retry only for a future time and safe error code", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(retryOutboxMessage(
      db, sample.id, "lease_token_123456789",
      "2026-12-28T13:05:00.000Z", "telegram_rate_limited",
      { now: "2026-12-28T13:00:00.000Z" },
    )).resolves.toBe(true);
    expect(calls[0].values).toContain("telegram_rate_limited");
    await expect(retryOutboxMessage(
      db, sample.id, "lease_token_123456789",
      "2026-12-28T13:00:00.000Z", "telegram_rate_limited",
      { now: "2026-12-28T13:00:00.000Z" },
    )).rejects.toThrow("outbox_retry_must_be_in_future");
  });

  it("moves only an expired sending lease to unknown", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(markExpiredOutboxMessageUnknown(
      db, sample.id, { now: "2026-12-28T13:02:00.000Z" },
    )).resolves.toBe(true);
    expect(calls[0].sql).toContain("status = 'sending'");
    expect(calls[0].sql).toContain("julianday(lease_expires_at) <= julianday(?)");
  });

  it("marks ambiguous delivery unknown instead of retrying", async () => {
    const { db } = makeDb({ changes: 1 });
    await expect(markOutboxUnknown(
      db, sample.id, "lease_token_123456789", "telegram_response_ambiguous",
      { now: "2026-12-28T13:00:30.000Z" },
    )).resolves.toBe(true);
  });

  it("marks definitive permanent errors as failed", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(failOutboxMessage(
      db, sample.id, "lease_token_123456789", "recipient_unavailable",
      { now: "2026-12-28T13:00:30.000Z" },
    )).resolves.toBe(true);
    expect(calls[0].sql).toContain("status = 'failed'");
  });

  it("fails closed on D1 errors", async () => {
    const { db } = makeDb({ success: false });
    await expect(markOutboxUnknown(
      db, sample.id, "lease_token_123456789", "telegram_response_ambiguous",
    )).rejects.toThrow("outbox_storage_error");
  });
});
