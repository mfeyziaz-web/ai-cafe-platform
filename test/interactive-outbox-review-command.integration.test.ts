import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createInteractiveOutboxReviewHandler } from "../src/interactive-outbox-review-command";

const db = (env as unknown as { DB: D1Database }).DB;
const now = "2026-12-29T14:00:00.000Z";
const adminId = "review_cmd_admin";
const otherId = "review_cmd_other";
const adminTelegramId = 991001;
const otherTelegramId = 991002;
const operationId = "review_cmd_operation_01";

async function cleanup() {
  await db.prepare("DELETE FROM audit_events WHERE entity_type = 'telegram_outbox_operation' AND entity_id = ?")
    .bind(operationId).run();
  await db.prepare("DELETE FROM telegram_outbox_operations WHERE id = ?").bind(operationId).run();
  await db.prepare("DELETE FROM user_roles WHERE user_id IN (?, ?)").bind(adminId, otherId).run();
  await db.prepare("DELETE FROM users WHERE id IN (?, ?)").bind(adminId, otherId).run();
}

async function seed() {
  await db.prepare("INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'Admin', 'active', ?, ?)")
    .bind(adminId, String(adminTelegramId), now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'super_admin', ?)")
    .bind(adminId, now).run();
  await db.prepare("INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'Other', 'active', ?, ?)")
    .bind(otherId, String(otherTelegramId), now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'specialist', ?)")
    .bind(otherId, now).run();
  await db.prepare(`
    INSERT INTO telegram_outbox_operations (
      id, idempotency_key, operation_type, recipient_user_id, template_key,
      payload_ref, telegram_message_id, status, attempt_count, created_at, updated_at, error_code
    ) VALUES (?, ?, 'edit_message', ?, 'specialist_category_menu.v1',
      ?, '42', 'unknown', 1, ?, ?, 'transport_outcome_unknown')
  `).bind(operationId, operationId + "_key", otherId, operationId + "_payload", now, now).run();
}

function update(senderId: number, chatType: string, text: string) {
  return {
    update_id: 7001,
    message: {
      message_id: 10,
      text,
      from: { id: senderId },
      chat: { id: senderId, type: chatType },
    },
  } as unknown as Record<string, unknown>;
}

describe("private super-admin outbox review command", () => {
  beforeEach(async () => {
    await cleanup();
    await seed();
  });

  it("commits an authorized private command and audit with inbox domain effects", async () => {
    const handler = createInteractiveOutboxReviewHandler(db);
    const result = await handler(
      update(adminTelegramId, "private", `/reviewoutbox ${operationId} sent Verified in Telegram`),
      { updateId: "7001", receivedAt: now },
    );
    expect(result.domainEffects).toHaveLength(2);
    const committed = await db.batch(result.domainEffects);
    expect(committed[0].meta.changes).toBe(1);
    expect(committed[1].meta.changes).toBe(1);

    const operation = await db.prepare("SELECT status, error_code FROM telegram_outbox_operations WHERE id = ?")
      .bind(operationId).first();
    expect(operation).toEqual({ status: "sent", error_code: null });
    const audit = await db.prepare("SELECT action, actor_id, reason FROM audit_events WHERE entity_id = ?")
      .bind(operationId).first();
    expect(audit).toEqual({
      action: "interactive_outbox_unknown_confirmed_sent",
      actor_id: adminId,
      reason: "Verified in Telegram",
    });
  });

  it("does not add a second audit event when the same command is replayed", async () => {
    const handler = createInteractiveOutboxReviewHandler(db);
    const command = update(adminTelegramId, "private", `/reviewoutbox ${operationId} sent Verified once`);
    const first = await handler(command, { updateId: "7001", receivedAt: now });
    await db.batch(first.domainEffects);
    const second = await handler(command, { updateId: "7002", receivedAt: now });
    await db.batch(second.domainEffects);
    const audits = await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?")
      .bind(operationId).all();
    expect(audits.results).toHaveLength(1);
  });

  it("does not produce effects for group chats or malformed commands", async () => {
    const handler = createInteractiveOutboxReviewHandler(db);
    const group = await handler(
      update(adminTelegramId, "group", `/reviewoutbox ${operationId} sent Verified`),
      { updateId: "7001", receivedAt: now },
    );
    const malformed = await handler(
      update(adminTelegramId, "private", `/reviewoutbox ${operationId} maybe Verified`),
      { updateId: "7002", receivedAt: now },
    );
    expect(group.domainEffects).toHaveLength(0);
    expect(malformed.domainEffects).toHaveLength(0);
  });

  it("does not change the operation or write an audit event for a non-admin", async () => {
    const handler = createInteractiveOutboxReviewHandler(db);
    const result = await handler(
      update(otherTelegramId, "private", `/reviewoutbox ${operationId} not_sent Not verified`),
      { updateId: "7003", receivedAt: now },
    );
    await db.batch(result.domainEffects);
    const operation = await db.prepare("SELECT status FROM telegram_outbox_operations WHERE id = ?")
      .bind(operationId).first<{ status: string }>();
    const audit = await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?").bind(operationId).all();
    expect(operation?.status).toBe("unknown");
    expect(audit.results).toHaveLength(0);
  });
});
