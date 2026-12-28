import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { listEligibleSpecialistRecipients } from "../src/specialist-notification-recipients";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "specialist_recipient_it_";
const categoryPrefix = "specialist_category_it_";
const parentCategory = categoryPrefix + "parent";
const childCategory = categoryPrefix + "child";
const otherCategory = categoryPrefix + "other";
const now = "2026-12-29T13:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM specialist_category_preferences WHERE specialist_user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM specialist_notification_preferences WHERE specialist_user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(childCategory).run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(otherCategory).run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(parentCategory).run();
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
    await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, 'Parent category')")
      .bind(parentCategory, categoryPrefix + "parent").run();
    await db.prepare("INSERT INTO categories (id, parent_id, slug, name) VALUES (?, ?, ?, 'Child category')")
      .bind(childCategory, parentCategory, categoryPrefix + "child").run();
    await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, 'Other category')")
      .bind(otherCategory, categoryPrefix + "other").run();

    await seedUser(prefix + "eligible", "active", "specialist", "approved");
    await seedUser(prefix + "unfiltered", "active", "specialist", "approved");
    await seedUser(prefix + "pending_identity", "active", "specialist", "pending");
    await seedUser(prefix + "suspended", "suspended", "specialist", "approved");
    await seedUser(prefix + "employer", "active", "employer", "approved");
    await seedUser(prefix + "disabled_filter", "active", "specialist", "approved");
    await seedUser(prefix + "category_match", "active", "specialist", "approved");
    await seedUser(prefix + "category_miss", "active", "specialist", "approved");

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

    await db.prepare(`
      INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at)
      VALUES (?, ?, ?), (?, ?, ?)
    `).bind(
      prefix + "category_match", parentCategory, now,
      prefix + "category_miss", otherCategory, now,
    ).run();
  });

  it("returns only active, identity-approved specialists matching budget preferences", async () => {
    const result = await listEligibleSpecialistRecipients(db, {
      type: "fixed", fixed: 900, currency: "EUR",
    });
    expect(result).toEqual([
      { specialistUserId: prefix + "category_match" },
      { specialistUserId: prefix + "category_miss" },
      { specialistUserId: prefix + "eligible" },
      { specialistUserId: prefix + "unfiltered" },
    ]);
  });

  it("excludes specialists with disabled or active budget filters for negotiable projects", async () => {
    const result = await listEligibleSpecialistRecipients(db, { type: "negotiable" });
    expect(result.map((item) => item.specialistUserId)).toEqual([
      prefix + "category_match",
      prefix + "category_miss",
      prefix + "unfiltered",
    ]);
  });

  it("matches a selected parent category to projects in its descendants", async () => {
    const result = await listEligibleSpecialistRecipients(
      db,
      { type: "fixed", fixed: 900, currency: "EUR" },
      childCategory,
    );
    expect(result.map((item) => item.specialistUserId)).toEqual([
      prefix + "category_match",
      prefix + "eligible",
      prefix + "unfiltered",
    ]);
  });

  it("keeps all categories eligible when no category preference is configured", async () => {
    const result = await listEligibleSpecialistRecipients(
      db,
      { type: "fixed", fixed: 900, currency: "EUR" },
      otherCategory,
    );
    expect(result.map((item) => item.specialistUserId)).toContain(prefix + "eligible");
    expect(result.map((item) => item.specialistUserId)).toContain(prefix + "unfiltered");
    expect(result.map((item) => item.specialistUserId)).toContain(prefix + "category_miss");
  });
});
