import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

const db = (env as unknown as { DB: D1Database }).DB;
const timestamp = "2026-12-29T00:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM telegram_outbox_operations WHERE id LIKE 'interactive_schema_%'").run();
  await db.prepare("DELETE FROM telegram_outbox WHERE id = 'interactive_schema_legacy_01'").run();
}

describe("D1 integration: isolated interactive Telegram outbox schema", () => {
  beforeEach(cleanup);

  it("accepts a valid message edit intent", async () => {
    await db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, recipient_user_id, template_key,
        payload_ref, telegram_message_id, status, attempt_count, created_at, updated_at
      ) VALUES (?, ?, 'edit_message', ?, 'specialist.category_menu', ?,
        '123456789', 'pending', 0, ?, ?)
    `).bind(
      "interactive_schema_edit_01",
      "interactive_schema_edit_key_01",
      "schema_user_0001",
      "category_menu_payload_0001",
      timestamp,
      timestamp,
    ).run();

    const row = await db.prepare(
      "SELECT operation_type, status, telegram_message_id FROM telegram_outbox_operations WHERE id = ?",
    ).bind("interactive_schema_edit_01").first();
    expect(row).toEqual({
      operation_type: "edit_message",
      status: "pending",
      telegram_message_id: "123456789",
    });
  });

  it("accepts a valid callback acknowledgement without a recipient or message id", async () => {
    await db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, template_key, payload_ref,
        callback_query_id, status, attempt_count, created_at, updated_at
      ) VALUES (?, ?, 'answer_callback_query', 'specialist.callback_ack',
        ?, ?, 'pending', 0, ?, ?)
    `).bind(
      "interactive_schema_ack_01",
      "interactive_schema_ack_key_01",
      "callback_payload_0001",
      "callback-query-id-00000001",
      timestamp,
      timestamp,
    ).run();

    const row = await db.prepare(
      "SELECT operation_type, recipient_user_id, callback_query_id FROM telegram_outbox_operations WHERE id = ?",
    ).bind("interactive_schema_ack_01").first();
    expect(row).toEqual({
      operation_type: "answer_callback_query",
      recipient_user_id: null,
      callback_query_id: "callback-query-id-00000001",
    });
  });

  it("rejects edit intents without a message id", async () => {
    await expect(db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, recipient_user_id, template_key,
        payload_ref, status, attempt_count, created_at, updated_at
      ) VALUES ('interactive_schema_bad_edit', 'interactive_schema_bad_edit_key',
        'edit_message', 'schema_user_0001', 'specialist.category_menu',
        'category_menu_payload_0001', 'pending', 0, ?, ?)
    `).bind(timestamp, timestamp).run()).rejects.toThrow();
  });

  it("rejects callback acknowledgements carrying an unrelated recipient", async () => {
    await expect(db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, recipient_user_id, template_key,
        payload_ref, callback_query_id, status, attempt_count, created_at, updated_at
      ) VALUES ('interactive_schema_bad_ack', 'interactive_schema_bad_ack_key',
        'answer_callback_query', 'schema_user_0001', 'specialist.callback_ack',
        'callback_payload_0001', 'callback-query-id-00000002',
        'pending', 0, ?, ?)
    `).bind(timestamp, timestamp).run()).rejects.toThrow();
  });

  it("rejects unknown operation types and duplicate idempotency keys", async () => {
    await expect(db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, template_key, payload_ref,
        callback_query_id, created_at, updated_at
      ) VALUES ('interactive_schema_bad_kind', 'interactive_schema_bad_kind_key',
        'send_message', 'specialist.callback_ack', 'callback_payload_0001',
        'callback-query-id-00000003', ?, ?)
    `).bind(timestamp, timestamp).run()).rejects.toThrow();

    await db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, template_key, payload_ref,
        callback_query_id, created_at, updated_at
      ) VALUES ('interactive_schema_dup_01', 'interactive_schema_dup_key',
        'answer_callback_query', 'specialist.callback_ack', 'callback_payload_0001',
        'callback-query-id-00000004', ?, ?)
    `).bind(timestamp, timestamp).run();

    await expect(db.prepare(`
      INSERT INTO telegram_outbox_operations (
        id, idempotency_key, operation_type, template_key, payload_ref,
        callback_query_id, created_at, updated_at
      ) VALUES ('interactive_schema_dup_02', 'interactive_schema_dup_key',
        'answer_callback_query', 'specialist.callback_ack', 'callback_payload_0001',
        'callback-query-id-00000005', ?, ?)
    `).bind(timestamp, timestamp).run()).rejects.toThrow();
  });

  it("leaves the legacy message outbox contract unchanged", async () => {
    await db.prepare(`
      INSERT INTO telegram_outbox (
        id, idempotency_key, kind, recipient_user_id, template_key, payload_ref,
        status, attempt_count, created_at, updated_at
      ) VALUES (
        'interactive_schema_legacy_01', 'interactive_schema_legacy_key_01',
        'telegram_message', 'schema_user_0001', 'welcome.pending_registration',
        'welcome_payload_0123456789abcdef', 'pending', 0, ?, ?
      )
    `).bind(timestamp, timestamp).run();

    const row = await db.prepare(
      "SELECT kind, status FROM telegram_outbox WHERE id = 'interactive_schema_legacy_01'",
    ).first();
    expect(row).toEqual({ kind: "telegram_message", status: "pending" });
  });
});
