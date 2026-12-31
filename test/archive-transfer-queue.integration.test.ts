import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { enqueueArchiveTransfer } from "../src/archive-transfer-queue";
import { deliverNextArchiveTransfer } from "../src/archive-transfer-delivery";
import {
  claimNextArchiveTransfer,
  failArchiveTransfer,
  markArchiveTransferSent,
  markArchiveTransferUnknown,
  recoverExpiredArchiveTransfers,
  retryArchiveTransfer,
} from "../src/archive-transfer-runner";

const db = (env as unknown as { DB: D1Database }).DB;
const stamp = "2026-12-29T10:00:00.000Z";
const prefix = "archive_queue_it_";

async function cleanup() {
  await db.prepare("DELETE FROM telegram_archive_transfer_jobs WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}
async function seed() {
  await db.prepare(
    "INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
  ).bind(prefix + "owner", "992001", "Archive test", stamp, stamp).run();
  await db.prepare(
    "INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'pending', ?)",
  ).bind(prefix + "verification", prefix + "owner", stamp).run();
}
beforeEach(async () => { await cleanup(); await seed(); });

describe("archive transfer queue", () => {
  it("routes identity documents to the separate archive and supports pending verification", async () => {
    const result = await enqueueArchiveTransfer(db, {
      id: prefix + "identity-job", idempotencyKey: prefix + "identity-key",
      kind: "identity_document", ownerUserId: prefix + "owner",
      identityVerificationId: prefix + "verification",
      sourceChatId: "992001", sourceMessageId: "71", now: stamp,
    });
    expect(result).toEqual({ id: prefix + "identity-job", destination: "identity_archive", status: "pending" });
  });

  it("routes ordinary files only to the project archive", async () => {
    const result = await enqueueArchiveTransfer(db, {
      id: prefix + "project-job", idempotencyKey: prefix + "project-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "72", now: stamp,
    });
    expect(result.destination).toBe("project_archive");
  });

  it("returns the original job for an exact idempotent replay", async () => {
    const input = {
      id: prefix + "replay-job", idempotencyKey: prefix + "replay-key",
      kind: "project_attachment" as const, ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "73", now: stamp,
    };
    await enqueueArchiveTransfer(db, input);
    expect(await enqueueArchiveTransfer(db, { ...input, id: prefix + "replay-other" }))
      .toEqual({ id: prefix + "replay-job", destination: "project_archive", status: "existing" });
  });

  it("rejects reusing an idempotency key for a different source message", async () => {
    const input = {
      id: prefix + "conflict-job", idempotencyKey: prefix + "conflict-key",
      kind: "project_attachment" as const, ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "74", now: stamp,
    };
    await enqueueArchiveTransfer(db, input);
    await expect(enqueueArchiveTransfer(db, { ...input, sourceMessageId: "75" }))
      .rejects.toThrow("archive_transfer_idempotency_conflict");
  });

  it("rejects identity documents without a matching verification", async () => {
    await expect(enqueueArchiveTransfer(db, {
      id: prefix + "bad-job", idempotencyKey: prefix + "bad-key",
      kind: "identity_document", ownerUserId: prefix + "owner",
      identityVerificationId: prefix + "missing-verification",
      sourceChatId: "992001", sourceMessageId: "76", now: stamp,
    })).rejects.toThrow();
  });

  it("rejects non-private or malformed Telegram source identifiers", async () => {
    await expect(enqueueArchiveTransfer(db, {
      id: prefix + "bad-source", idempotencyKey: prefix + "bad-source-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "not-a-chat", sourceMessageId: "77", now: stamp,
    })).rejects.toThrow("invalid_archive_transfer_source");
  });

  it("accepts a signed 32-digit Telegram chat ID and rejects a bare minus sign", async () => {
    const signedChatId = "-" + "1".repeat(32);
    const result = await enqueueArchiveTransfer(db, {
      id: prefix + "signed-job", idempotencyKey: prefix + "signed-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: signedChatId, sourceMessageId: "78", now: stamp,
    });
    expect(result.status).toBe("pending");

    await expect(enqueueArchiveTransfer(db, {
      id: prefix + "minus-job", idempotencyKey: prefix + "minus-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "-", sourceMessageId: "79", now: stamp,
    })).rejects.toThrow("invalid_archive_transfer_source");
  });

  it("claims a queued transfer and records a confirmed destination message", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "claim-job", idempotencyKey: prefix + "claim-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "80", now: stamp,
    });
    const claimed = await claimNextArchiveTransfer(db, {
      now: stamp, leaseToken: "archive_queue_lease_0001",
    });
    expect(claimed?.id).toBe(prefix + "claim-job");
    expect(await markArchiveTransferSent(
      db, prefix + "claim-job", "archive_queue_lease_0001", "901", 
      { now: new Date(Date.parse(stamp) + 1_000).toISOString() },
    )).toBe(true);
    const saved = await db.prepare(
      "SELECT status, destination_message_id FROM telegram_archive_transfer_jobs WHERE id = ?",
    ).bind(prefix + "claim-job").first<{ status: string; destination_message_id: string }>();
    expect(saved).toEqual({ status: "sent", destination_message_id: "901" });
  });

  it("reschedules a definite rate limit with backoff and does not claim it early", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "retry-job", idempotencyKey: prefix + "retry-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "811", now: stamp,
    });
    const first = await claimNextArchiveTransfer(db, {
      now: stamp, leaseToken: "archive_queue_lease_0011",
    });
    expect(first?.attempt_count).toBe(1);
    expect(await retryArchiveTransfer(
      db, prefix + "retry-job", "archive_queue_lease_0011", "telegram_rate_limited",
      { now: new Date(Date.parse(stamp) + 1_000).toISOString() },
    )).toBe("rescheduled");
    expect(await claimNextArchiveTransfer(db, {
      now: new Date(Date.parse(stamp) + 20_000).toISOString(),
      leaseToken: "archive_queue_lease_0012",
    })).toBeNull();
    const due = await claimNextArchiveTransfer(db, {
      now: new Date(Date.parse(stamp) + 31_000).toISOString(),
      leaseToken: "archive_queue_lease_0013",
    });
    expect(due?.id).toBe(prefix + "retry-job");
    expect(due?.attempt_count).toBe(2);
  });

  it("stops retrying after the bounded attempt count", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "retry-limit-job", idempotencyKey: prefix + "retry-limit-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "812", now: stamp,
    });
    let current = stamp;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const lease = "archive_queue_lease_00" + String(20 + attempt);
      const claimed = await claimNextArchiveTransfer(db, { now: current, leaseToken: lease });
      expect(claimed?.attempt_count).toBe(attempt);
      const result = await retryArchiveTransfer(
        db, prefix + "retry-limit-job", lease, "telegram_rate_limited", { now: current },
      );
      if (attempt < 5) {
        expect(result).toBe("rescheduled");
        const saved = await db.prepare(
          "SELECT next_attempt_at FROM telegram_archive_transfer_jobs WHERE id = ?",
        ).bind(prefix + "retry-limit-job").first<{ next_attempt_at: string }>();
        current = new Date(Date.parse(saved!.next_attempt_at) + 1).toISOString();
      } else {
        expect(result).toBe("failed");
      }
    }
    const saved = await db.prepare(
      "SELECT status, error_code FROM telegram_archive_transfer_jobs WHERE id = ?",
    ).bind(prefix + "retry-limit-job").first();
    expect(saved).toEqual({ status: "failed", error_code: "telegram_rate_limited" });
  });


  it("routes an identity document only to the identity archive destination", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "delivery-identity", idempotencyKey: prefix + "delivery-identity-key",
      kind: "identity_document", ownerUserId: prefix + "owner",
      identityVerificationId: prefix + "verification",
      sourceChatId: "992001", sourceMessageId: "813", now: stamp,
    });
    const copyMessage = async (input: {
      destinationChatId: string; sourceChatId: string; sourceMessageId: string;
    }) => {
      expect(input.destinationChatId).toBe("-1002222222222");
      expect(input.sourceMessageId).toBe("813");
      return { status: "sent" as const, destinationMessageId: "991" };
    };
    const outcome = await deliverNextArchiveTransfer(
      db, { copyMessage },
      { projectArchiveChatId: "-1001111111111", identityArchiveChatId: "-1002222222222" },
      { now: stamp, leaseToken: "archive_delivery_lease_001" },
    );
    expect(outcome).toEqual({ status: "sent", jobId: prefix + "delivery-identity" });
  });

  it("does not claim or transfer to a missing identity archive destination", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "delivery-missing", idempotencyKey: prefix + "delivery-missing-key",
      kind: "identity_document", ownerUserId: prefix + "owner",
      identityVerificationId: prefix + "verification",
      sourceChatId: "992001", sourceMessageId: "814", now: stamp,
    });
    const copyMessage = async () => {
      throw new Error("must_not_call_transport");
    };
    const outcome = await deliverNextArchiveTransfer(
      db, { copyMessage },
      { projectArchiveChatId: "-1001111111111" },
      { now: stamp, leaseToken: "archive_delivery_lease_002" },
    );
    expect(outcome).toEqual({
      status: "failed", jobId: prefix + "delivery-missing",
      errorCode: "archive_destination_unconfigured",
    });
  });

  it("moves an expired sending lease to unknown instead of retrying it", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "expired-job", idempotencyKey: prefix + "expired-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "81", now: stamp,
    });
    await claimNextArchiveTransfer(db, {
      now: stamp, leaseDurationMs: 10_000, leaseToken: "archive_queue_lease_0002",
    });
    const recovered = await recoverExpiredArchiveTransfers(db, {
      now: new Date(Date.parse(stamp) + 10_000).toISOString(),
    });
    expect(recovered).toBe(1);
    const saved = await db.prepare(
      "SELECT status, error_code FROM telegram_archive_transfer_jobs WHERE id = ?",
    ).bind(prefix + "expired-job").first<{ status: string; error_code: string }>();
    expect(saved).toEqual({ status: "unknown", error_code: "delivery_lease_expired" });
  });
  it("marks a definitively rejected transfer as failed and clears its lease", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "failed-job", idempotencyKey: prefix + "failed-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "82", now: stamp,
    });
    await claimNextArchiveTransfer(db, {
      now: stamp, leaseToken: "archive_queue_lease_0003",
    });
    expect(await failArchiveTransfer(
      db, prefix + "failed-job", "archive_queue_lease_0003", "telegram_forbidden",
      { now: new Date(Date.parse(stamp) + 1_000).toISOString() },
    )).toBe(true);
    const saved = await db.prepare(
      "SELECT status, error_code, lease_token, lease_expires_at FROM telegram_archive_transfer_jobs WHERE id = ?",
    ).bind(prefix + "failed-job").first();
    expect(saved).toEqual({
      status: "failed", error_code: "telegram_forbidden",
      lease_token: null, lease_expires_at: null,
    });
  });

  it("marks an ambiguous delivery outcome unknown and never requeues it", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "unknown-job", idempotencyKey: prefix + "unknown-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "83", now: stamp,
    });
    await claimNextArchiveTransfer(db, {
      now: stamp, leaseToken: "archive_queue_lease_0004",
    });
    expect(await markArchiveTransferUnknown(
      db, prefix + "unknown-job", "archive_queue_lease_0004", "telegram_timeout",
      { now: new Date(Date.parse(stamp) + 1_000).toISOString() },
    )).toBe(true);
    const saved = await db.prepare(
      "SELECT status, error_code, lease_token FROM telegram_archive_transfer_jobs WHERE id = ?",
    ).bind(prefix + "unknown-job").first();
    expect(saved).toEqual({
      status: "unknown", error_code: "telegram_timeout", lease_token: null,
    });
    expect(await claimNextArchiveTransfer(db, {
      now: new Date(Date.parse(stamp) + 2_000).toISOString(),
      leaseToken: "archive_queue_lease_0005",
    })).toBeNull();
  });


  it("routes project attachments only to the project archive destination", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "delivery-project", idempotencyKey: prefix + "delivery-project-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "815", now: stamp,
    });
    const copyMessage = async (input: {
      destinationChatId: string; sourceChatId: string; sourceMessageId: string;
    }) => {
      expect(input.destinationChatId).toBe("-1001111111111");
      expect(input.sourceMessageId).toBe("815");
      return { status: "sent" as const, destinationMessageId: "992" };
    };
    const outcome = await deliverNextArchiveTransfer(
      db, { copyMessage },
      { projectArchiveChatId: "-1001111111111", identityArchiveChatId: "-1002222222222" },
      { now: stamp, leaseToken: "archive_delivery_lease_003" },
    );
    expect(outcome).toEqual({ status: "sent", jobId: prefix + "delivery-project" });
  });

  it("reschedules a definitive retryable delivery failure without sending again immediately", async () => {
    await enqueueArchiveTransfer(db, {
      id: prefix + "delivery-retry", idempotencyKey: prefix + "delivery-retry-key",
      kind: "project_attachment", ownerUserId: prefix + "owner",
      sourceChatId: "992001", sourceMessageId: "816", now: stamp,
    });
    let calls = 0;
    const copyMessage = async () => {
      calls += 1;
      return { status: "retryable_failure" as const, errorCode: "telegram_rate_limited" };
    };
    const outcome = await deliverNextArchiveTransfer(
      db, { copyMessage }, { projectArchiveChatId: "-1001111111111" },
      { now: stamp, leaseToken: "archive_delivery_lease_004" },
    );
    expect(outcome).toEqual({ status: "rescheduled", jobId: prefix + "delivery-retry" });
    expect(calls).toBe(1);
    const notDue = await deliverNextArchiveTransfer(
      db, { copyMessage }, { projectArchiveChatId: "-1001111111111" },
      {
        now: new Date(Date.parse(stamp) + 20_000).toISOString(),
        leaseToken: "archive_delivery_lease_005",
      },
    );
    expect(notDue).toEqual({ status: "idle" });
    expect(calls).toBe(1);
  });

});
