import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createSpecialistCategoryCallbackHandler } from "../src/specialist-category-callback";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "category_action_outbox_it_";
const userId = prefix + "specialist";
const categoryId = prefix + "category";
const now = "2026-12-29T13:00:00.000Z";

function update(action: "add" | "remove", updateId: number, targetCategoryId = categoryId) {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback_${updateId}`,
      from: { id: 880001 },
      message: { message_id: 42, chat: { id: 880001, type: "private" } },
      data: `sc1:${action}:${targetCategoryId}`,
    },
  };
}

async function cleanup() {
  await db.prepare("DELETE FROM telegram_outbox_operations WHERE idempotency_key IN (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind("sc1_ack_880101", "sc1_edit_880101", "sc1_ack_880102", "sc1_edit_880102", "sc1_ack_880103", "sc1_edit_880103", "sc1_ack_880104", "sc1_edit_880104", "sc1_ack_880105", "sc1_edit_880105", "sc1_ack_880106", "sc1_edit_880106", "sc1_ack_880107", "sc1_edit_880107").run();
  await db.prepare("DELETE FROM telegram_interactive_payloads WHERE recipient_user_id = ?")
    .bind(userId).run();
  await db.prepare("DELETE FROM specialist_category_preferences WHERE specialist_user_id = ?")
    .bind(userId).run();
  await db.prepare("DELETE FROM identity_verifications WHERE user_id = ?").bind(userId).run();
  await db.prepare("DELETE FROM user_roles WHERE user_id = ?").bind(userId).run();
  await db.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
  await db.prepare("DELETE FROM categories WHERE id LIKE 'capcat_%' OR id LIKE 'caprace_%'").run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(categoryId).run();
}

async function seed() {
  await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, 'Action Test Category')")
    .bind(categoryId, categoryId).run();
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '880001', 'Action Test Specialist', 'active', ?, ?)
  `).bind(userId, now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'specialist', ?)")
    .bind(userId, now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)")
    .bind(userId + "_verification", userId, now).run();
}

describe("D1 integration: specialist category action outbox", () => {
  beforeEach(async () => {
    await cleanup();
    await seed();
  });

  it("commits add preference, acknowledgement, payload and menu edit together", async () => {
    const handler = createSpecialistCategoryCallbackHandler(db);
    const result = await handler(update("add", 880101), {
      updateId: "880101",
      receivedAt: now,
    });
    expect(result.domainEffects).toHaveLength(4);
    await db.batch(result.domainEffects);

    const preference = await db.prepare(
      "SELECT category_id FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).first<{ category_id: string }>();
    expect(preference?.category_id).toBe(categoryId);

    const operations = await db.prepare(`
      SELECT operation_type, template_key, status
      FROM telegram_outbox_operations
      WHERE idempotency_key IN (?, ?)
      ORDER BY operation_type
    `).bind("sc1_ack_880101", "sc1_edit_880101").all();
    expect(operations.results).toHaveLength(2);
    expect(operations.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation_type: "answer_callback_query", template_key: "callback.ack.v1", status: "pending" }),
      expect.objectContaining({ operation_type: "edit_message", template_key: "specialist_category_menu.v1", status: "pending" }),
    ]));

    const payload = await db.prepare(
      "SELECT payload_json FROM telegram_interactive_payloads WHERE recipient_user_id = ?",
    ).bind(userId).first<{ payload_json: string }>();
    expect(JSON.parse(payload?.payload_json ?? "{}")).toEqual({
      kind: "specialist_category_menu.v1",
      page: 0,
    });
  });

  it("rolls back the preference and outbox intents when any atomic effect fails", async () => {
    const handler = createSpecialistCategoryCallbackHandler(db);
    const result = await handler(update("add", 880102), {
      updateId: "880102",
      receivedAt: now,
    });
    const invalid = db.prepare("INSERT INTO table_that_does_not_exist (id) VALUES ('fail')");
    await expect(db.batch([...result.domainEffects, invalid])).rejects.toThrow();

    const preference = await db.prepare(
      "SELECT category_id FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).first();
    const operations = await db.prepare(
      "SELECT id FROM telegram_outbox_operations WHERE idempotency_key IN (?, ?)",
    ).bind("sc1_ack_880102", "sc1_edit_880102").all();
    const payloads = await db.prepare(
      "SELECT id FROM telegram_interactive_payloads WHERE recipient_user_id = ?",
    ).bind(userId).all();
    expect(preference).toBeNull();
    expect(operations.results).toHaveLength(0);
    expect(payloads.results).toHaveLength(0);
  });

  it("removes a selected category and queues the matching menu refresh", async () => {
    await db.prepare(
      "INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at) VALUES (?, ?, ?)",
    ).bind(userId, categoryId, now).run();

    const handler = createSpecialistCategoryCallbackHandler(db);
    const result = await handler(update("remove", 880104), {
      updateId: "880104",
      receivedAt: now,
    });
    await db.batch(result.domainEffects);

    const preference = await db.prepare(
      "SELECT category_id FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).first();
    expect(preference).toBeNull();

    const payload = await db.prepare(
      "SELECT payload_json FROM telegram_interactive_payloads WHERE recipient_user_id = ?",
    ).bind(userId).first<{ payload_json: string }>();
    expect(JSON.parse(payload?.payload_json ?? "{}")).toEqual({
      kind: "specialist_category_menu.v1",
      page: 0,
    });

    const operations = await db.prepare(
      "SELECT operation_type FROM telegram_outbox_operations WHERE idempotency_key IN (?, ?)",
    ).bind("sc1_ack_880104", "sc1_edit_880104").all();
    expect(operations.results).toHaveLength(2);
  });

  it("enforces the 50-category limit in the D1 write even when an add callback is processed", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => `capcat_${String(index).padStart(3, "0")}`);
    for (const id of ids) {
      await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, ?)")
        .bind(id, id, `Cap category ${id}`).run();
      await db.prepare(
        "INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at) VALUES (?, ?, ?)",
      ).bind(userId, id, now).run();
    }

    const handler = createSpecialistCategoryCallbackHandler(db);
    const result = await handler(update("add", 880105), {
      updateId: "880105",
      receivedAt: now,
    });
    await db.batch(result.domainEffects);

    const count = await db.prepare(
      "SELECT COUNT(*) AS count FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).first<{ count: number }>();
    const target = await db.prepare(
      "SELECT category_id FROM specialist_category_preferences WHERE specialist_user_id = ? AND category_id = ?",
    ).bind(userId, categoryId).first();
    expect(count?.count).toBe(50);
    expect(target).toBeNull();
  });

  it("keeps the 50-category cap under two concurrent add callbacks", async () => {
    const existingIds = Array.from({ length:  49 }, (_, index) => `caprace_${String(index).padStart(3, "0")}`);
    const candidateIds = ["caprace_candidate_a", "caprace_candidate_b"];
    for (const id of [...existingIds, ...candidateIds]) {
      await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, ?)")
        .bind(id, id, `Concurrent category ${id}`).run();
    }
    for (const id of existingIds) {
      await db.prepare(
        "INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at) VALUES (?, ?, ?)",
      ).bind(userId, id, now).run();
    }

    const handler = createSpecialistCategoryCallbackHandler(db);
    const [first, second] = await Promise.all([
      handler(update("add", 880106, candidateIds[0]), { updateId: "880106", receivedAt: now }),
      handler(update("add", 880107, candidateIds[1]), { updateId: "880107", receivedAt: now }),
    ]);
    await Promise.all([
      db.batch(first.domainEffects),
      db.batch(second.domainEffects),
    ]);

    const count = await db.prepare(
      "SELECT COUNT(*) AS count FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).first<{ count: number }>();
    expect(count?.count).toBe(50);
  });

  it("does not duplicate category or outbox effects when the same update is replayed", async () => {
    const handler = createSpecialistCategoryCallbackHandler(db);
    const incoming = update("add", 880103);
    const context = { updateId: "880103", receivedAt: now };
    const first = await handler(incoming, context);
    await db.batch(first.domainEffects);

    const replay = await handler(incoming, context);
    await expect(db.batch(replay.domainEffects)).rejects.toThrow();

    const preferences = await db.prepare(
      "SELECT category_id FROM specialist_category_preferences WHERE specialist_user_id = ?",
    ).bind(userId).all();
    const operations = await db.prepare(
      "SELECT id FROM telegram_outbox_operations WHERE idempotency_key IN (?, ?)",
    ).bind("sc1_ack_880103", "sc1_edit_880103").all();
    const payloads = await db.prepare(
      "SELECT id FROM telegram_interactive_payloads WHERE recipient_user_id = ?",
    ).bind(userId).all();
    expect(preferences.results).toHaveLength(1);
    expect(operations.results).toHaveLength(2);
    expect(payloads.results).toHaveLength(1);
  });
});
