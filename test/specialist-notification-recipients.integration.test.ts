import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { listEligibleSpecialistRecipients } from "../src/specialist-notification-recipients";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "specialist_recipient_it_";
const now = "2026-12-29T13:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM specialist_notification_preferences WHERE specialist_user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}

async function seedUser(id: string, status: string, role: string, identityStatus: string): Promise<void> {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, ?, 'Test Specialist', ?, ?, ?)
  `).bind(id, id, status, now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, ?, ?)")
    .bind(id, role, now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, ?, ?)")
    .bind(id + "_verification", id, identityStatus, now).run();
}

describe("D1 integration: eligible specialist notification recipients", () => {
  beforeEach(async () => {
    await cleanup();
    await seedUser(prefix + "eligible", "active", "specialist", "approved");
    await seedUser(prefix + "unfiltered", "active", "specialist", "approved");
    await seedUser(prefix + "pending_identity", "active", "specialist", "pending");
    await seedUser(prefix + "suspended", "suspended", "specialist", "approved");
    await seedUser(prefix + "employer", "active", "employer", "approved");
    await seedUser(prefix + "disabled_filter", "active", "specialist", "approved");
    await db.prepare(`
      INSERT INTO specialist_notification_preferences
        (specialist_user_id, min_budget, max_budget, currency, enabled, created_at, updated_at)
      VALUES (?, 500, 1500, 'EUR', 0, ?, ?)
    `).bind(prefix + "disabled_filter", now, now).run();
    await db.prepare(`
      INSERT INTO specialist_notification_preferences
        (specialist_user_id, min_budget, max_budget, currency, enabled, created_at, updated_at)
      VALUES (?, 500, 1500, 'EUR', 1, ?, ?)
    `).bind(prefix + "eligible", now, now).run();
  });

  it("returns only active, identity-approved specialists matching budget preferences", async () => {
    const result = await listEligibleSpecialistRecipients(db, {
      type: "fixed", fixed: 900, currency: "EUR",
    });
    expect(result).toEqual([
      { specialistUserId: prefix + "eligible" },
      { specialistUserId: prefix + "unfiltered" },
    ]);
  });

  it("excludes specialists with disabled or active budget filters for negotiable projects", async () => {
    const result = await listEligibleSpecialistRecipients(db, { type: "negotiable" });
    expect(result.map((item) => item.specialistUserId)).toEqual([
      prefix + "unfiltered",
    ]);
  });
});
