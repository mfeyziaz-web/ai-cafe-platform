import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  claimNextInteractiveOutboxOperation,
  failInteractiveOutboxOperation,
  markInteractiveOutboxSent,
  markInteractiveOutboxUnknown,
  prepareInteractiveOutboxOperation,
  recoverExpiredInteractiveOutboxBatch,
  retryInteractiveOutboxOperation,
} from "../src/interactive-outbox";

const db = (env as unknown as { DB: D1Database }).DB;
const now = "2026-12-29T01:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare(
    "DELETE FROM telegram_outbox_operations WHERE id LIKE 'interactive_lifecycle_%'",
  ).run();
}

async function insertEdit(id: string, createdAt = now): Promise<void> {
  await db.prepare(`
    INSERT INTO telegram_outbox_operations (
      id, idempotency_key, operation_type, recipient_user_id, template_key,
      payload_ref, telegram_message_id, status, attempt_count, created_at, updated_at
    ) VALUES (?, ?, 'edit_message', 'lifecycle_user_01',
      'specialist.category_menu', 'category_payload_0001', '123456789',
      'pending', 0, ?, ?)
  `).bind(id, `${id}_key`, createdAt, createdAt).run();
}

async function insertAck(id: string, createdAt = now): Promise<void> {
  await db.prepare(`
    INSERT INTO telegram_outbox_operations (
      id, idempotency_key, operation_type, template_key, payload_ref,
      callback_query_id, status, attempt_count, created_at, updated_at
    ) VALUES (?, ?, 'answer_callback_query', 'specialist.callback_ack',
      'callback_payload_0001', 'callback-query-id-00000001',
      'pending', 0, ?, ?)
  `).bind(id, `${id}_key`, createdAt, createdAt).run();
}

describe("D1 integration: interactive outbox lifecycle", () => {
  beforeEach(cleanup);

  it("prepares valid edit and callback operations without executing writes", async () => {
    const edit = prepareInteractiveOutboxOperation(db, {
      id: "interactive_lifecycle_edit",
      idempotencyKey: "interactive_lifecycle_edit_key",
      operationType: "edit_message",
      recipientUserId: "lifecycle_user_01",
      templateKey: "specialist.category_menu",
      payloadRef: "category_payload_0001",
      telegramMessageId: "123456789",
      createdAt: now,
    });
    const ack = prepareInteractiveOutboxOperation(db, {
      id: "interactive_lifecycle_ack",
      idempotencyKey: "interactive_lifecycle_ack_key",
      operationType: "answer_callback_query",
      templateKey: "specialist.callback_ack",
      payloadRef: "callback_payload_0001",
      callbackQueryId: "callback-query-id-00000001",
      createdAt: now,
    });

    expect(await db.prepare(
      "SELECT COUNT(*) AS count FROM telegram_outbox_operations WHERE id LIKE 'interactive_lifecycle_%'",
    ).first<{ count: number }>()).toEqual({ count: 0 });

    const results = await db.batch([edit, ack]);
    expect(results.every((result) => result.success)).toBe(true);
    expect(await db.prepare(
      "SELECT COUNT(*) AS count FROM telegram_outbox_operations WHERE id LIKE 'interactive_lifecycle_%'",
    ).first<{ count: number }>()).toEqual({ count: 2 });
  });

  it("rejects malformed operation targets before preparing SQL", () => {
    expect(() => prepareInteractiveOutboxOperation(db, {
      id: "interactive_lifecycle_bad",
      idempotencyKey: "interactive_lifecycle_bad_key",
      operationType: "edit_message",
      recipientUserId: "lifecycle_user_01",
      templateKey: "specialist.category_menu",
      payloadRef: "category_payload_0001",
      createdAt: now,
    })).toThrow("invalid_interactive_edit_target");

    expect(() => prepareInteractiveOutboxOperation(db, {
      id: "interactive_lifecycle_bad_ack",
      idempotencyKey: "interactive_lifecycle_bad_ack_key",
      operationType: "answer_callback_query",
      recipientUserId: "lifecycle_user_01",
      templateKey: "specialist.callback_ack",
      payloadRef: "callback_payload_0001",
      callbackQueryId: "callback-query-id-00000001",
      createdAt: now,
    })).toThrow("invalid_interactive_callback_target");
  });

  it("prioritizes callback acknowledgements and claims each operation once", async () => {
    await insertEdit("interactive_lifecycle_edit");
    await insertAck("interactive_lifecycle_ack");

    const claimed = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_001",
    });
    expect(claimed?.id).toBe("interactive_lifecycle_ack");
    expect(claimed?.operation_type).toBe("answer_callback_query");
    expect(claimed?.attempt_count).toBe(1);

    const next = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_002",
    });
    expect(next?.id).toBe("interactive_lifecycle_edit");
    expect(await claimNextInteractiveOutboxOperation(db, { now })).toBeNull();
  });

  it("serializes edits to the same Telegram message until the earlier edit is definitively sent", async () => {
    await insertEdit("interactive_lifecycle_order_a", "2026-12-29T01:00:00.000Z");
    await insertEdit("interactive_lifecycle_order_b", "2026-12-29T01:00:01.000Z");

    const first = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_008",
    });
    expect(first?.id).toBe("interactive_lifecycle_order_a");

    // A later edit to the same message must wait while the first is sending.
    expect(await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_009",
    })).toBeNull();

    expect(await markInteractiveOutboxSent(
      db, first!.id, first!.lease_token, { now },
    )).toBe(true);

    const second = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_010",
    });
    expect(second?.id).toBe("interactive_lifecycle_order_b");
  });

  it("preserves insertion order when edits share the same timestamp", async () => {
    await insertEdit("interactive_lifecycle_same_time_a", now);
    await insertEdit("interactive_lifecycle_same_time_b", now);

    const first = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_013",
    });
    expect(first?.id).toBe("interactive_lifecycle_same_time_a");
    expect(await markInteractiveOutboxSent(
      db, first!.id, first!.lease_token, { now },
    )).toBe(true);

    const second = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_014",
    });
    expect(second?.id).toBe("interactive_lifecycle_same_time_b");
  });

  it("does not bypass an earlier edit with an ambiguous delivery outcome", async () => {
    await insertEdit("interactive_lifecycle_unknown_a", "2026-12-29T01:00:00.000Z");
    await insertEdit("interactive_lifecycle_unknown_b", "2026-12-29T01:00:01.000Z");

    const first = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_011",
    });
    expect(first?.id).toBe("interactive_lifecycle_unknown_a");
    expect(await markInteractiveOutboxUnknown(
      db, first!.id, first!.lease_token, "ambiguous_result", { now },
    )).toBe(true);

    // Unknown means Telegram may already have applied the edit; preserve order.
    expect(await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_012",
    })).toBeNull();
  });

  it("fences stale lease tokens and marks a definitive success", async () => {
    await insertEdit("interactive_lifecycle_fence");
    const claimed = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_003",
    });
    expect(claimed).not.toBeNull();

    expect(await markInteractiveOutboxSent(
      db, claimed!.id, "interactive_lease_token_stale", { now },
    )).toBe(false);
    expect(await markInteractiveOutboxSent(
      db, claimed!.id, claimed!.lease_token, { now },
    )).toBe(true);

    const row = await db.prepare(
      "SELECT status, lease_token, sent_at FROM telegram_outbox_operations WHERE id = ?",
    ).bind(claimed!.id).first<{ status: string; lease_token: string | null; sent_at: string | null }>();
    expect(row).toEqual({ status: "sent", lease_token: null, sent_at: now });
  });

  it("retries only known transient failures and keeps ambiguous outcomes terminal", async () => {
    await insertEdit("interactive_lifecycle_retry");
    const claimed = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_004",
    });
    expect(claimed).not.toBeNull();

    const retryAt = "2026-12-29T01:01:00.000Z";
    expect(await retryInteractiveOutboxOperation(
      db, claimed!.id, claimed!.lease_token, retryAt, "temporary_error", { now },
    )).toBe(true);

    const retryClaim = await claimNextInteractiveOutboxOperation(db, {
      now: retryAt,
      leaseToken: "interactive_lease_token_005",
    });
    expect(retryClaim?.attempt_count).toBe(2);
    expect(await markInteractiveOutboxUnknown(
      db, retryClaim!.id, retryClaim!.lease_token, "ambiguous_result", { now: retryAt },
    )).toBe(true);

    expect(await claimNextInteractiveOutboxOperation(db, {
      now: "2026-12-29T02:00:00.000Z",
    })).toBeNull();
  });

  it("records permanent failures and recovers expired leases as unknown", async () => {
    await insertEdit("interactive_lifecycle_failed");
    const failed = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseToken: "interactive_lease_token_006",
    });
    expect(await failInteractiveOutboxOperation(
      db, failed!.id, failed!.lease_token, "permanent_rejection", { now },
    )).toBe(true);

    await insertAck("interactive_lifecycle_expired");
    const expired = await claimNextInteractiveOutboxOperation(db, {
      now,
      leaseDurationMs: 10_000,
      leaseToken: "interactive_lease_token_007",
    });
    expect(expired?.id).toBe("interactive_lifecycle_expired");

    const recovered = await recoverExpiredInteractiveOutboxBatch(db, {
      now: "2026-12-29T01:00:10.000Z",
      maxBatchSize: 10,
    });
    expect(recovered).toBe(1);

    const rows = await db.prepare(
      "SELECT id, status, error_code FROM telegram_outbox_operations WHERE id IN (?, ?) ORDER BY id",
    ).bind("interactive_lifecycle_expired", "interactive_lifecycle_failed").all();
    expect(rows.results).toEqual([
      { id: "interactive_lifecycle_expired", status: "unknown", error_code: "delivery_lease_expired" },
      { id: "interactive_lifecycle_failed", status: "failed", error_code: "permanent_rejection" },
    ]);
  });
});
