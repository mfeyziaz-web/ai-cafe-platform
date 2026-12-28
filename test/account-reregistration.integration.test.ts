import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "account_rereg_it_";
const oldUserId = `${prefix}old_user`;
const newUserId = `${prefix}new_user`;
const telegramUserId = "991234567890";
const anonymizedTelegramId = `${prefix}anon_7f4a9c2e`;

describe("D1 integration: account anonymization and re-registration schema contract", () => {
  beforeEach(async () => {
    await db.prepare("DELETE FROM identity_verifications WHERE user_id LIKE ?")
      .bind(`${prefix}%`).run();
    await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ? OR granted_by LIKE ?")
      .bind(`${prefix}%`, `${prefix}%`).run();
    await db.prepare("DELETE FROM audit_events WHERE actor_id LIKE ? OR id LIKE ?")
      .bind(`${prefix}%`, `${prefix}%`).run();
    await db.prepare("DELETE FROM users WHERE id LIKE ?")
      .bind(`${prefix}%`).run();
  });

  it("preserves historical foreign-key references while allowing a fresh row for the same Telegram account", async () => {
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'Old account', 'active', ?, ?)
    `).bind(oldUserId, telegramUserId, now, now).run();

    await db.prepare(`
      INSERT INTO user_roles (user_id, role, granted_at)
      VALUES (?, 'specialist', ?)
    `).bind(oldUserId, now).run();

    await db.prepare(`
      INSERT INTO identity_verifications (id, user_id, status, created_at)
      VALUES (?, ?, 'approved', ?)
    `).bind(`${prefix}verification`, oldUserId, now).run();

    await db.prepare(`
      INSERT INTO audit_events (id, actor_id, action, entity_type, entity_id, created_at)
      VALUES (?, ?, 'integration_test', 'user', ?, ?)
    `).bind(`${prefix}audit`, oldUserId, oldUserId, now).run();

    // Model the proposed anonymization boundary: detach the real Telegram ID
    // from the historical row without changing its primary key or FK targets.
    await db.prepare(`
      UPDATE users
      SET telegram_user_id = ?, status = 'anonymized',
          display_name = 'Deleted account', updated_at = ?
      WHERE id = ? AND status = 'active' AND telegram_user_id = ?
    `).bind(anonymizedTelegramId, now, oldUserId, telegramUserId).run();

    const historical = await db.prepare(`
      SELECT id, telegram_user_id, status FROM users WHERE id = ?
    `).bind(oldUserId).first<{ id: string; telegram_user_id: string; status: string }>();
    expect(historical).toEqual({
      id: oldUserId,
      telegram_user_id: anonymizedTelegramId,
      status: "anonymized",
    });

    // The same Telegram ID can now belong to a distinct, pending account.
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'New account', 'pending', ?, ?)
    `).bind(newUserId, telegramUserId, now, now).run();

    const newAccount = await db.prepare(`
      SELECT id, status FROM users WHERE telegram_user_id = ?
    `).bind(telegramUserId).first<{ id: string; status: string }>();
    expect(newAccount).toEqual({ id: newUserId, status: "pending" });

    const oldRoles = await db.prepare(
      "SELECT role FROM user_roles WHERE user_id = ?",
    ).bind(oldUserId).all<{ role: string }>();
    const newRoles = await db.prepare(
      "SELECT role FROM user_roles WHERE user_id = ?",
    ).bind(newUserId).all<{ role: string }>();
    expect(oldRoles.results.map((row) => row.role)).toEqual(["specialist"]);
    expect(newRoles.results).toHaveLength(0);

    const oldVerification = await db.prepare(
      "SELECT status FROM identity_verifications WHERE user_id = ?",
    ).bind(oldUserId).first<{ status: string }>();
    const newVerification = await db.prepare(
      "SELECT id FROM identity_verifications WHERE user_id = ?",
    ).bind(newUserId).first();
    expect(oldVerification).toEqual({ status: "approved" });
    expect(newVerification).toBeNull();

    const historicalAudit = await db.prepare(
      "SELECT actor_id FROM audit_events WHERE id = ?",
    ).bind(`${prefix}audit`).first<{ actor_id: string }>();
    expect(historicalAudit).toEqual({ actor_id: oldUserId });
  });

  it("does not allow re-registration before the historical row releases the Telegram ID", async () => {
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'Existing account', 'active', ?, ?)
    `).bind(oldUserId, telegramUserId, now, now).run();

    await expect(db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'Premature account', 'pending', ?, ?)
    `).bind(newUserId, telegramUserId, now, now).run()).rejects.toThrow();
  });

  it("rolls back the anonymization update if the subsequent account insert fails", async () => {
    const now = new Date().toISOString();
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'Historical account', 'active', ?, ?)
    `).bind(oldUserId, telegramUserId, now, now).run();

    // Occupy the new primary key so the second statement in the batch fails.
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, ?, 'Collision account', 'pending', ?, ?)
    `).bind(newUserId, "991234567891", now, now).run();

    await expect(db.batch([
      db.prepare(`
        UPDATE users
        SET telegram_user_id = ?, status = 'anonymized',
            display_name = 'Deleted account', updated_at = ?
        WHERE id = ? AND status = 'active' AND telegram_user_id = ?
      `).bind(anonymizedTelegramId, now, oldUserId, telegramUserId),
      db.prepare(`
        INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
        VALUES (?, ?, 'New account', 'pending', ?, ?)
      `).bind(newUserId, telegramUserId, now, now),
    ])).rejects.toThrow();

    const historical = await db.prepare(
      "SELECT telegram_user_id, status FROM users WHERE id = ?",
    ).bind(oldUserId).first<{ telegram_user_id: string; status: string }>();
    expect(historical).toEqual({
      telegram_user_id: telegramUserId,
      status: "active",
    });
  });

  it("allows only one concurrent registration for the same Telegram ID", async () => {
    const now = new Date().toISOString();
    const attempts = await Promise.allSettled([
      db.prepare(`
        INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
        VALUES (?, ?, 'Concurrent account A', 'pending', ?, ?)
      `).bind(`${prefix}race_a`, telegramUserId, now, now).run(),
      db.prepare(`
        INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
        VALUES (?, ?, 'Concurrent account B', 'pending', ?, ?)
      `).bind(`${prefix}race_b`, telegramUserId, now, now).run(),
    ]);

    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    const rows = await db.prepare(
      "SELECT id FROM users WHERE telegram_user_id = ?",
    ).bind(telegramUserId).all<{ id: string }>();
    expect(rows.results).toHaveLength(1);
    expect([`${prefix}race_a`, `${prefix}race_b`]).toContain(rows.results[0]?.id);
  });

});