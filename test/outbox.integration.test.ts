import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  claimNextOutboxMessage,
  failOutboxMessage,
  markOutboxSent,
  markOutboxUnknown,
  markExpiredOutboxMessageUnknown,
  prepareOutboxMessage,
  retryOutboxMessage,
} from "../src/outbox";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "outbox_it_";
const baseTime = "2026-12-28T13:00:00.000Z";

function message(suffix: string) {
  return {
    id: `${prefix}msg_${suffix}`,
    idempotencyKey: `${prefix}key_${suffix}`,
    recipientUserId: "user_ref_integration",
    templateKey: "integration.test_message",
    payloadRef: "payload_ref_integration",
    createdAt: baseTime,
  };
}

async function seed(suffix: string): Promise<void> {
  await prepareOutboxMessage(db, message(suffix)).run();
}

async function status(id: string): Promise<string | null> {
  const row = await db.prepare(
    "SELECT status FROM telegram_outbox WHERE id = ?",
  ).bind(id).first<{ status: string }>();
  return row?.status ?? null;
}

describe("D1 integration: Telegram outbox state machine", () => {
  beforeEach(async () => {
    await db.prepare("DELETE FROM telegram_outbox WHERE id LIKE ?")
      .bind(`${prefix}%`).run();
  });

  it("enforces the unique idempotency key at the D1 boundary", async () => {
    await seed("idempotency_first");
    const duplicate = {
      ...message("idempotency_second"),
      idempotencyKey: message("idempotency_first").idempotencyKey,
    };
    await expect(prepareOutboxMessage(db, duplicate).run()).rejects.toThrow();
    const rows = await db.prepare(
      "SELECT id FROM telegram_outbox WHERE idempotency_key = ?",
    ).bind(duplicate.idempotencyKey).all<{ id: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]?.id).toBe(message("idempotency_first").id);
  });

  it("allows only one of two concurrent workers to claim a due message", async () => {
    const item = message("race_001");
    await seed("race_001");

    const [first, second] = await Promise.all([
      claimNextOutboxMessage(db, {
        now: baseTime,
        leaseToken: "outbox_lease_worker_one",
      }),
      claimNextOutboxMessage(db, {
        now: baseTime,
        leaseToken: "outbox_lease_worker_two",
      }),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect([first, second].filter(Boolean)[0]?.id).toBe(item.id);
    expect(await status(item.id)).toBe("sending");
  });

  it("rejects stale lease completion and accepts the current lease", async () => {
    const item = message("fence_001");
    await seed("fence_001");
    const first = await claimNextOutboxMessage(db, {
      now: baseTime,
      leaseDurationMs: 10_000,
      leaseToken: "outbox_lease_original",
    });
    expect(first?.id).toBe(item.id);

    await expect(markOutboxSent(
      db, item.id, "outbox_lease_original", "12345",
      { now: "2026-12-28T13:00:11.000Z" },
    )).resolves.toBe(false);

    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T13:00:11.000Z",
      leaseToken: "outbox_lease_replacement",
    })).resolves.toBeNull();

    await expect(markOutboxSent(
      db, item.id, "outbox_lease_original", "12345",
      { now: "2026-12-28T13:00:12.000Z" },
    )).resolves.toBe(false);
    await expect(markExpiredOutboxMessageUnknown(
      db, item.id, { now: "2026-12-28T13:00:12.000Z" },
    )).resolves.toBe(true);
    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T13:10:00.000Z",
      leaseToken: "outbox_lease_after_expiry",
    })).resolves.toBeNull();
    expect(await status(item.id)).toBe("unknown");
  });

  it("does not automatically reclaim an ambiguous unknown delivery", async () => {
    const item = message("unknown_001");
    await seed("unknown_001");
    const claimed = await claimNextOutboxMessage(db, {
      now: baseTime,
      leaseToken: "outbox_lease_unknown",
    });
    expect(claimed?.id).toBe(item.id);

    await expect(markOutboxUnknown(
      db, item.id, "outbox_lease_unknown", "telegram_response_ambiguous",
      { now: "2026-12-28T13:00:10.000Z" },
    )).resolves.toBe(true);

    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T13:10:00.000Z",
      leaseToken: "outbox_lease_later",
    })).resolves.toBeNull();
    expect(await status(item.id)).toBe("unknown");
  });

  it("reclaims a transient retry only after its scheduled time", async () => {
    const item = message("retry_001");
    await seed("retry_001");
    await claimNextOutboxMessage(db, {
      now: baseTime,
      leaseToken: "outbox_lease_retry",
    });

    await expect(retryOutboxMessage(
      db, item.id, "outbox_lease_retry",
      "2026-12-28T13:05:00.000Z", "telegram_rate_limited",
      { now: "2026-12-28T13:00:10.000Z" },
    )).resolves.toBe(true);

    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T13:04:59.000Z",
      leaseToken: "outbox_lease_too_early",
    })).resolves.toBeNull();

    const due = await claimNextOutboxMessage(db, {
      now: "2026-12-28T13:05:00.000Z",
      leaseToken: "outbox_lease_due",
    });
    expect(due?.id).toBe(item.id);
    expect(due?.attempt_count).toBe(2);
  });

  it("keeps definitive failures out of automatic claim", async () => {
    const item = message("failed_001");
    await seed("failed_001");
    await claimNextOutboxMessage(db, {
      now: baseTime,
      leaseToken: "outbox_lease_failed",
    });

    await expect(failOutboxMessage(
      db, item.id, "outbox_lease_failed", "recipient_unavailable",
      { now: "2026-12-28T13:00:10.000Z" },
    )).resolves.toBe(true);

    await expect(claimNextOutboxMessage(db, {
      now: "2026-12-28T14:00:00.000Z",
      leaseToken: "outbox_lease_after_failure",
    })).resolves.toBeNull();
    expect(await status(item.id)).toBe("failed");
  });
});
