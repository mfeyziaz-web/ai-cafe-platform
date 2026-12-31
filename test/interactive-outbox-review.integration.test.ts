import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { resolveInteractiveOutboxUnknown } from "../src/interactive-outbox-review";

const db = (env as unknown as { DB: D1Database }).DB;
const now = "2026-12-29T14:00:00.000Z";
const adminId = "outbox_review_admin";
const ordinaryId = "outbox_review_user";
const adminTelegramId = "990001";
const ordinaryTelegramId = "990002";
const operationId = "outbox_review_edit_01";

async function cleanup() {
  await db.prepare("DELETE FROM audit_events WHERE entity_type = 'telegram_outbox_operation' AND entity_id = ?")
    .bind(operationId).run();
  await db.prepare("DELETE FROM telegram_outbox_operations WHERE id = ?").bind(operationId).run();
  await db.prepare("DELETE FROM user_roles WHERE user_id IN (?, ?)").bind(adminId, ordinaryId).run();
  await db.prepare("DELETE FROM users WHERE id IN (?, ?)").bind(adminId, ordinaryId).run();
}

async function seed() {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, ?, 'Outbox Review Admin', 'active', ?, ?)
  `).bind(adminId, adminTelegramId, now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'super_admin', ?)")
    .bind(adminId, now).run();
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, ?, 'Ordinary User', 'active', ?, ?)
  `).bind(ordinaryId, ordinaryTelegramId, now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'specialist', ?)")
    .bind(ordinaryId, now).run();
  await db.prepare(`
    INSERT INTO telegram_outbox_operations (
      id, idempotency_key, operation_type, recipient_user_id, template_key,
      payload_ref, telegram_message_id, status, attempt_count, created_at, updated_at, error_code
    ) VALUES (?, ?, 'edit_message', ?, 'specialist_category_menu.v1',
      ?, '42', 'unknown', 1, ?, ?, 'transport_outcome_unknown')
  `).bind(operationId, operationId + "_key", ordinaryId, operationId + "_payload", now, now).run();
}

describe("D1 integration: audited interactive outbox recovery", () => {
  beforeEach(async () => {
    await cleanup();
    await seed();
  });

  it("allows an active super_admin to confirm delivery and records an audit event atomically", async () => {
    await expect(resolveInteractiveOutboxUnknown(db, {
      operationId,
      trustedTelegramUserId: adminTelegramId,
      decision: "confirmed_sent",
      reason: "Checked Telegram message state with the operator.",
      now,
    })).resolves.toEqual({ operationId, status: "sent" });

    const operation = await db.prepare(
      "SELECT status, sent_at, error_code FROM telegram_outbox_operations WHERE id = ?",
    ).bind(operationId).first();
    expect(operation).toEqual({ status: "sent", sent_at: now, error_code: null });

    const audit = await db.prepare(
      "SELECT action, actor_id, reason FROM audit_events WHERE entity_type = 'telegram_outbox_operation' AND entity_id = ?",
    ).bind(operationId).first();
    expect(audit).toEqual({
      action: "interactive_outbox_unknown_confirmed_sent",
      actor_id: adminId,
      reason: "Checked Telegram message state with the operator.",
    });
  });

  it("allows an active super_admin to confirm non-delivery without retrying the ambiguous operation", async () => {
    await expect(resolveInteractiveOutboxUnknown(db, {
      operationId,
      trustedTelegramUserId: adminTelegramId,
      decision: "confirmed_not_sent",
      reason: "Verified that Telegram did not apply the edit.",
      now,
    })).resolves.toEqual({ operationId, status: "failed" });

    const operation = await db.prepare(
      "SELECT status, sent_at, error_code FROM telegram_outbox_operations WHERE id = ?",
    ).bind(operationId).first();
    expect(operation).toEqual({ status: "failed", sent_at: null, error_code: "admin_confirmed_not_sent" });
  });

  it("rejects a non-admin and leaves both operation and audit log unchanged", async () => {
    await expect(resolveInteractiveOutboxUnknown(db, {
      operationId,
      trustedTelegramUserId: ordinaryTelegramId,
      decision: "confirmed_sent",
      reason: "Not an administrator.",
      now,
    })).rejects.toThrow("interactive_outbox_review_not_authorized_or_conflict");

    const operation = await db.prepare(
      "SELECT status FROM telegram_outbox_operations WHERE id = ?",
    ).bind(operationId).first<{ status: string }>();
    const audits = await db.prepare(
      "SELECT id FROM audit_events WHERE entity_type = 'telegram_outbox_operation' AND entity_id = ?",
    ).bind(operationId).all();
    expect(operation?.status).toBe("unknown");
    expect(audits.results).toHaveLength(0);
  });

  it("allows only one concurrent administrative resolution and records one audit event", async () => {
    const outcomes = await Promise.allSettled([
      resolveInteractiveOutboxUnknown(db, {
        operationId,
        trustedTelegramUserId: adminTelegramId,
        decision: "confirmed_sent",
        reason: "Concurrent review A.",
        now,
      }),
      resolveInteractiveOutboxUnknown(db, {
        operationId,
        trustedTelegramUserId: adminTelegramId,
        decision: "confirmed_not_sent",
        reason: "Concurrent review B.",
        now,
      }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    const audit = await db.prepare(
      "SELECT id FROM audit_events WHERE entity_type = 'telegram_outbox_operation' AND entity_id = ?",
    ).bind(operationId).all();
    expect(audit.results).toHaveLength(1);
    const operation = await db.prepare(
      "SELECT status FROM telegram_outbox_operations WHERE id = ?",
    ).bind(operationId).first<{ status: string }>();
    expect(["sent", "failed"]).toContain(operation?.status);
  });

  it("rejects a second resolution after the operation has left unknown", async () => {
    await resolveInteractiveOutboxUnknown(db, {
      operationId,
      trustedTelegramUserId: adminTelegramId,
      decision: "confirmed_sent",
      reason: "First verified resolution.",
      now,
    });
    await expect(resolveInteractiveOutboxUnknown(db, {
      operationId,
      trustedTelegramUserId: adminTelegramId,
      decision: "confirmed_not_sent",
      reason: "Conflicting second resolution.",
      now,
    })).rejects.toThrow("interactive_outbox_review_not_authorized_or_conflict");
  });
});
