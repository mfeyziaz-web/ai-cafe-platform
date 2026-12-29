import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createListUnknownOutboxHandler } from "../src/list-unknown-outbox-command";

const db = (env as unknown as { DB: D1Database }).DB;
const now = "2026-12-29T14:00:00.000Z";
const adminId = "list_cmd_admin";
const otherId = "list_cmd_other";
const adminTelegramId = 992001;
const otherTelegramId = 992002;

async function cleanup() {
  await db.prepare("DELETE FROM telegram_interactive_payloads WHERE id = 'list_cmd_payload_01' OR id IN (SELECT payload_ref FROM telegram_outbox_operations WHERE idempotency_key LIKE 'admin_unknown_71%')").run();
  await db.prepare("DELETE FROM telegram_outbox_operations WHERE id = 'list_cmd_unknown_01' OR idempotency_key LIKE 'admin_unknown_71%'").run();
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
    ) VALUES ('list_cmd_unknown_01', 'list_cmd_unknown_01_key', 'edit_message', ?,
      'specialist_category_menu.v1', 'list_cmd_payload_01', '77',
      'unknown', 1, ?, ?, 'transport_outcome_unknown')
  `).bind(otherId, now, now).run();
}

function update(senderId: number, chatType: string, text: string) {
  return {
    update_id: 7101,
    message: { message_id: 11, text, from: { id: senderId }, chat: { id: senderId, type: chatType } },
  } as unknown as Record<string, unknown>;
}

describe("private super-admin listunknown command", () => {
  beforeEach(async () => { await cleanup(); await seed(); });

  it("atomically queues a private report containing only unknown operation IDs and statuses", async () => {
    const handler = createListUnknownOutboxHandler(db);
    const result = await handler(update(adminTelegramId, "private", "/listunknown"), {
      updateId: "7101", receivedAt: now,
    });
    expect(result.domainEffects).toHaveLength(2);
    const committed = await db.batch(result.domainEffects);
    expect(committed.every((item) => item.success)).toBe(true);

    const operation = await db.prepare(`
      SELECT operation_type, recipient_user_id, template_key, payload_ref, status
      FROM telegram_outbox_operations WHERE idempotency_key = 'admin_unknown_7101'
    `).first<{ operation_type: string; recipient_user_id: string; template_key: string; payload_ref: string; status: string }>();
    expect(operation).toMatchObject({
      operation_type: "send_message", recipient_user_id: adminId,
      template_key: "admin_unknown_outbox_list.v1", status: "pending",
    });
    const payload = await db.prepare("SELECT payload_json FROM telegram_interactive_payloads WHERE id = ?")
      .bind(operation!.payload_ref).first<{ payload_json: string }>();
    expect(JSON.parse(payload!.payload_json)).toEqual({
      kind: "admin_unknown_outbox_list.v1",
      items: [{ id: "list_cmd_unknown_01", status: "unknown" }],
    });
    expect(payload!.payload_json).not.toContain("Other");
    expect(payload!.payload_json).not.toContain(String(otherTelegramId));
  });

  it("does not queue reports for non-admins or group chats", async () => {
    const handler = createListUnknownOutboxHandler(db);
    const nonAdmin = await handler(update(otherTelegramId, "private", "/listunknown"), {
      updateId: "7102", receivedAt: now,
    });
    const group = await handler(update(adminTelegramId, "group", "/listunknown"), {
      updateId: "7103", receivedAt: now,
    });
    expect(nonAdmin.domainEffects).toHaveLength(0);
    expect(group.domainEffects).toHaveLength(0);
  });

  it("rejects commands explicitly addressed to a different bot", async () => {
    const handler = createListUnknownOutboxHandler(db);
    const result = await handler(update(adminTelegramId, "private", "/listunknown@OtherBot"), {
      updateId: "7105", receivedAt: now,
    });
    expect(result.domainEffects).toHaveLength(0);
  });

  it("does not queue duplicate reports for a replayed inbox update", async () => {
    const handler = createListUnknownOutboxHandler(db);
    const first = await handler(update(adminTelegramId, "private", "/listunknown"), {
      updateId: "7104", receivedAt: now,
    });
    await db.batch(first.domainEffects);
    const replay = await handler(update(adminTelegramId, "private", "/listunknown"), {
      updateId: "7104", receivedAt: now,
    });
    await expect(db.batch(replay.domainEffects)).rejects.toThrow();
    const rows = await db.prepare("SELECT id FROM telegram_outbox_operations WHERE idempotency_key = 'admin_unknown_7104'").all();
    expect(rows.results).toHaveLength(1);
  });
});
