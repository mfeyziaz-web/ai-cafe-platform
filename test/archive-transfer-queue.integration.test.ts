import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { enqueueArchiveTransfer } from "../src/archive-transfer-queue";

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
});
