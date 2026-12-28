import { describe, expect, it } from "vitest";
import {
  claimNextInboxUpdate,
  completeInboxUpdate,
  failInboxUpdate,
  retryInboxUpdate,
} from "../src/inbox-lease";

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
          return {
            success: options.success ?? true,
            results: options.rows ?? [],
            meta: { changes: options.changes ?? 0 },
          };
        },
        run: async () => {
          calls.push({ sql, values });
          return {
            success: options.success ?? true,
            results: [],
            meta: { changes: options.changes ?? 0 },
          };
        },
      }),
    }),
  } as unknown as D1Database;
  return { db, calls };
}

describe("Telegram inbox lease operations", () => {
  it("claims one eligible row atomically and excludes empty payloads", async () => {
    const row = {
      update_id: "123",
      payload_json: "{\"update_id\":123}",
      attempt_count: 1,
      received_at: "2026-12-28T12:00:00.000Z",
      lease_token: "lease_token_123456789",
      lease_expires_at: "2026-12-28T12:01:00.000Z",
    };
    const { db, calls } = makeDb({ rows: [row] });

    const claimed = await claimNextInboxUpdate(db, {
      now: "2026-12-28T12:00:00.000Z",
      leaseDurationMs: 60_000,
      leaseToken: row.lease_token,
    });

    expect(claimed).toEqual(row);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("UPDATE telegram_update_inbox");
    expect(calls[0].sql).toContain("RETURNING update_id, payload_json");
    expect(calls[0].sql).toContain("payload_json <> ''");
    expect(calls[0].sql).toContain("attempt_count = attempt_count + 1");
    expect(calls[0].sql).toContain("lease_expires_at IS NULL OR julianday(lease_expires_at)");
    expect(calls[0].values).toHaveLength(7);
  });

  it("returns null when no eligible row is available", async () => {
    const { db } = makeDb();
    await expect(
      claimNextInboxUpdate(db, {
        now: "2026-12-28T12:00:00.000Z",
        leaseToken: "lease_token_123456789",
      }),
    ).resolves.toBeNull();
  });

  it("rejects lease durations outside the bounded range", async () => {
    const { db } = makeDb();
    await expect(
      claimNextInboxUpdate(db, { leaseDurationMs: 1_000 }),
    ).rejects.toThrow("invalid_inbox_lease_duration");
  });

  it("completes only when the current lease token is still valid", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(
      completeInboxUpdate(db, "123", "lease_token_123456789", {
        now: "2026-12-28T12:00:30.000Z",
      }),
    ).resolves.toBe(true);
    expect(calls[0].sql).toContain("lease_token = ?");
    expect(calls[0].sql).toContain("julianday(lease_expires_at) > julianday(?)");
  });

  it("fences stale consumers when the conditional update changes no row", async () => {
    const { db } = makeDb({ changes: 0 });
    await expect(
      completeInboxUpdate(db, "123", "old_lease_token_123456", {
        now: "2026-12-28T12:02:00.000Z",
      }),
    ).resolves.toBe(false);
  });

  it("schedules a future retry and stores only a safe error code", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(
      retryInboxUpdate(
        db,
        "123",
        "lease_token_123456789",
        "2026-12-28T12:05:00.000Z",
        "temporary_storage_error",
        { now: "2026-12-28T12:00:00.000Z" },
      ),
    ).resolves.toBe(true);
    expect(calls[0].sql).toContain("next_attempt_at = ?");
    expect(calls[0].values).toContain("temporary_storage_error");
  });

  it("rejects non-future retries and unsafe error text", async () => {
    const { db } = makeDb();
    await expect(
      retryInboxUpdate(
        db,
        "123",
        "lease_token_123456789",
        "2026-12-28T12:00:00.000Z",
        "temporary_error",
        { now: "2026-12-28T12:00:00.000Z" },
      ),
    ).rejects.toThrow("inbox_retry_must_be_in_future");

    await expect(
      failInboxUpdate(db, "123", "lease_token_123456789", "private message text", {
        now: "2026-12-28T12:00:00.000Z",
      }),
    ).rejects.toThrow("invalid_inbox_error_code");
  });

  it("marks permanent failures with a constrained error code", async () => {
    const { db, calls } = makeDb({ changes: 1 });
    await expect(
      failInboxUpdate(db, "123", "lease_token_123456789", "unsupported_update", {
        now: "2026-12-28T12:00:00.000Z",
      }),
    ).resolves.toBe(true);
    expect(calls[0].sql).toContain("status = 'failed'");
    expect(calls[0].values).toContain("unsupported_update");
  });

  it("fails closed when D1 reports a storage error", async () => {
    const { db } = makeDb({ success: false });
    await expect(
      claimNextInboxUpdate(db, {
        leaseToken: "lease_token_123456789",
      }),
    ).rejects.toThrow("inbox_lease_storage_error");
  });
});
