import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  addSpecialistCategoryPreference,
  listSpecialistCategoryPreferences,
  removeSpecialistCategoryPreference,
  setSpecialistCategoryPreferences,
} from "../src/specialist-category-preferences";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "category_manage_it_";
const now = "2026-12-29T13:00:00.000Z";
const parentId = prefix + "parent";
const childId = prefix + "child";
const inactiveId = prefix + "inactive";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM specialist_category_preferences WHERE specialist_user_id LIKE ?")
    .bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE user_id LIKE ?")
    .bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?")
    .bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(childId).run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(inactiveId).run();
  await db.prepare("DELETE FROM categories WHERE id = ?").bind(parentId).run();
}

async function seedUser(id: string, role = "specialist", status = "active", identity = "approved") {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, ?, 'Category Preference Test', ?, ?, ?)
  `).bind(id, id, status, now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, ?, ?)")
    .bind(id, role, now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, ?, ?)")
    .bind(id + "_verification", id, identity, now).run();
}

describe("D1 integration: specialist category preference management", () => {
  beforeEach(async () => {
    await cleanup();
    await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, ?, 'Parent')")
      .bind(parentId, parentId).run();
    await db.prepare("INSERT INTO categories (id, parent_id, slug, name) VALUES (?, ?, ?, 'Child')")
      .bind(childId, parentId, childId).run();
    await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Inactive', 0)")
      .bind(inactiveId, inactiveId).run();
    await seedUser(prefix + "specialist");
    await seedUser(prefix + "pending", "specialist", "active", "pending");
    await seedUser(prefix + "employer", "employer");
    await seedUser(prefix + "suspended", "specialist", "suspended");
  });

  it("replaces, lists, and clears the selected categories", async () => {
    await setSpecialistCategoryPreferences(db, prefix + "specialist", [parentId, childId], now);
    expect(await listSpecialistCategoryPreferences(db, prefix + "specialist")).toEqual([
      { categoryId: childId, categoryName: "Child", parentCategoryId: parentId },
      { categoryId: parentId, categoryName: "Parent", parentCategoryId: null },
    ]);

    await setSpecialistCategoryPreferences(db, prefix + "specialist", [childId], now);
    expect((await listSpecialistCategoryPreferences(db, prefix + "specialist")).map(x => x.categoryId))
      .toEqual([childId]);

    await setSpecialistCategoryPreferences(db, prefix + "specialist", [], now);
    expect(await listSpecialistCategoryPreferences(db, prefix + "specialist")).toEqual([]);
  });

  it("adds and removes a preference idempotently", async () => {
    await addSpecialistCategoryPreference(db, prefix + "specialist", parentId, now);
    await addSpecialistCategoryPreference(db, prefix + "specialist", parentId, now);
    expect((await listSpecialistCategoryPreferences(db, prefix + "specialist")).map(x => x.categoryId))
      .toEqual([parentId]);

    await removeSpecialistCategoryPreference(db, prefix + "specialist", parentId);
    await removeSpecialistCategoryPreference(db, prefix + "specialist", parentId);
    expect(await listSpecialistCategoryPreferences(db, prefix + "specialist")).toEqual([]);
  });

  it("rejects inactive categories and duplicate category IDs", async () => {
    await expect(setSpecialistCategoryPreferences(db, prefix + "specialist", [inactiveId], now))
      .rejects.toThrow("specialist_category_not_available");
    await expect(setSpecialistCategoryPreferences(db, prefix + "specialist", [parentId, parentId], now))
      .rejects.toThrow("duplicate_specialist_category_preference");
  });

  it("requires an active specialist with approved identity verification", async () => {
    await expect(setSpecialistCategoryPreferences(db, prefix + "pending", [parentId], now))
      .rejects.toThrow("specialist_category_preferences_not_authorized");
    await expect(setSpecialistCategoryPreferences(db, prefix + "employer", [parentId], now))
      .rejects.toThrow("specialist_category_preferences_not_authorized");
    await expect(setSpecialistCategoryPreferences(db, prefix + "suspended", [parentId], now))
      .rejects.toThrow("specialist_category_preferences_not_authorized");
  });

  it("validates the maximum number of selected categories", async () => {
    const ids = Array.from({ length: 51 }, (_, index) => prefix + "category_" + index);
    await expect(setSpecialistCategoryPreferences(db, prefix + "specialist", ids, now))
      .rejects.toThrow("too_many_specialist_category_preferences");
  });
});
