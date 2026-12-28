import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createProjectDraft } from "../src/project-drafts";
import { submitProjectForReview } from "../src/project-review";
import { decideProjectModeration } from "../src/project-moderation";
import { publishApprovedProject } from "../src/project-publication";
import { listPublicProjects } from "../src/project-discovery";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "project_discovery_it_";
const now = "2026-12-29T13:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM project_events WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM project_moderation_decisions WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM projects WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}

async function seedProject(id: string, title: string): Promise<void> {
  await createProjectDraft(db, {
    id, eventId: id + "_created",
    employerUserId: prefix + "employer", categoryId: prefix + "category",
    title,
    description: "A public project description with enough detail for discovery testing.",
    budget: { type: "fixed", fixed: 250 }, currency: "EUR", now,
  });
  await submitProjectForReview(db, {
    projectId: id, eventId: id + "_submitted",
    employerUserId: prefix + "employer", now,
  });
  await decideProjectModeration(db, {
    projectId: id, decisionId: id + "_approved",
    actorUserId: prefix + "manager", decision: "approved", now,
  });
}

async function publish(id: string): Promise<void> {
  await publishApprovedProject(db, {
    projectId: id, eventId: id + "_published",
    actorUserId: prefix + "manager", now,
  });
}

describe("D1 integration: public project discovery", () => {
  beforeEach(async () => {
    await cleanup();
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, '982001', 'Private Employer Name', 'active', ?, ?)
    `).bind(prefix + "employer", now, now).run();
    await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
      .bind(prefix + "employer", now).run();
    await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)")
      .bind(prefix + "verification", prefix + "employer", now).run();
    await db.prepare(`
      INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
      VALUES (?, '982002', 'Publication Manager', 'active', ?, ?)
    `).bind(prefix + "manager", now, now).run();
    await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'manager', ?)")
      .bind(prefix + "manager", now).run();
    await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Design', 1)")
      .bind(prefix + "category", prefix + "category").run();
    await seedProject(prefix + "public_project", "Accessible mobile app design");
    await publish(prefix + "public_project");
    await seedProject(prefix + "hidden_project", "Hidden mobile app project");
  });

  it("returns only published public projects and excludes employer identity", async () => {
    const result = await listPublicProjects(db);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: prefix + "public_project",
      title: "Accessible mobile app design",
      categoryName: "Design",
      budgetType: "fixed",
      budgetFixed: 250,
      currency: "EUR",
    });
    expect(result.items[0]).not.toHaveProperty("employerUserId");
    expect(result.items[0]).not.toHaveProperty("displayName");
    expect(result.items[0]).not.toHaveProperty("telegramUserId");
  });

  it("supports category and text filters", async () => {
    const result = await listPublicProjects(db, {
      categoryId: prefix + "category",
      searchText: "mobile app",
    });
    expect(result.items.map((item) => item.id)).toEqual([prefix + "public_project"]);
  });

  it("escapes SQL LIKE wildcards in user search text", async () => {
    const result = await listPublicProjects(db, { searchText: "%_" });
    expect(result.items).toHaveLength(0);
  });

  it("validates pagination and search inputs", async () => {
    await expect(listPublicProjects(db, { limit: 0 })).rejects.toThrow("invalid_public_project_limit");
    await expect(listPublicProjects(db, { offset: -1 })).rejects.toThrow("invalid_public_project_offset");
    await expect(listPublicProjects(db, { searchText: "x" })).rejects.toThrow("invalid_public_project_search_text");
  });
});
