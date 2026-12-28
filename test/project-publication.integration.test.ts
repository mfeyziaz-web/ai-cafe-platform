import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createProjectDraft } from "../src/project-drafts";
import { submitProjectForReview } from "../src/project-review";
import { decideProjectModeration } from "../src/project-moderation";
import { publishApprovedProject } from "../src/project-publication";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "project_publication_it_";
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

async function seed(): Promise<void> {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '981995', 'Publication Employer', 'active', ?, ?)
  `).bind(prefix + "employer", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
    .bind(prefix + "employer", now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)")
    .bind(prefix + "verification", prefix + "employer", now).run();
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '981996', 'Publication Manager', 'active', ?, ?)
  `).bind(prefix + "manager", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'manager', ?)")
    .bind(prefix + "manager", now).run();
  await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Test', 1)")
    .bind(prefix + "category", prefix + "category").run();

  await createProjectDraft(db, {
    id: prefix + "project", eventId: prefix + "created",
    employerUserId: prefix + "employer", categoryId: prefix + "category",
    title: "Publication test project",
    description: "A project with sufficient detail to enter moderation and publication.",
    budget: { type: "negotiable" }, currency: "EUR", now,
  });
  await submitProjectForReview(db, {
    projectId: prefix + "project", eventId: prefix + "submitted",
    employerUserId: prefix + "employer", now,
  });
  await decideProjectModeration(db, {
    projectId: prefix + "project", decisionId: prefix + "approved",
    actorUserId: prefix + "manager", decision: "approved", now,
  });
}

describe("D1 integration: guarded publication of approved projects", () => {
  beforeEach(async () => { await cleanup(); await seed(); });

  it("publishes an approved project and records the visibility transition", async () => {
    await expect(publishApprovedProject(db, {
      projectId: prefix + "project", eventId: prefix + "published",
      actorUserId: prefix + "manager", now,
    })).resolves.toEqual({
      projectId: prefix + "project", status: "published", visibility: "public",
    });
    const project = await db.prepare(
      "SELECT status, visibility_status, published_at FROM projects WHERE id = ?",
    ).bind(prefix + "project").first();
    expect(project).toEqual({
      status: "published", visibility_status: "public", published_at: now,
    });
    const event = await db.prepare(
      "SELECT event_type FROM project_events WHERE id = ?",
    ).bind(prefix + "published").first<{ event_type: string }>();
    expect(event?.event_type).toBe("project_published");
  });

  it("does not allow an employer to publish a project", async () => {
    await expect(publishApprovedProject(db, {
      projectId: prefix + "project", eventId: prefix + "unauthorized",
      actorUserId: prefix + "employer", now,
    })).rejects.toThrow("project_publication_not_authorized_or_conflict");
    const row = await db.prepare("SELECT status, visibility_status FROM projects WHERE id = ?")
      .bind(prefix + "project").first();
    expect(row).toEqual({ status: "pending_review", visibility_status: "hidden" });
  });

  it("rejects publication without an approval decision", async () => {
    await db.prepare("DELETE FROM project_moderation_decisions WHERE project_id = ?")
      .bind(prefix + "project").run();
    await expect(publishApprovedProject(db, {
      projectId: prefix + "project", eventId: prefix + "no-approval",
      actorUserId: prefix + "manager", now,
    })).rejects.toThrow("project_publication_not_authorized_or_conflict");
  });

  it("rejects duplicate publication without creating a second event", async () => {
    await publishApprovedProject(db, {
      projectId: prefix + "project", eventId: prefix + "published-first",
      actorUserId: prefix + "manager", now,
    });
    await expect(publishApprovedProject(db, {
      projectId: prefix + "project", eventId: prefix + "published-again",
      actorUserId: prefix + "manager", now,
    })).rejects.toThrow("project_publication_not_authorized_or_conflict");
    const count = await db.prepare("SELECT COUNT(*) AS count FROM project_events WHERE project_id = ?")
      .bind(prefix + "project").first<{ count: number }>();
    expect(count?.count).toBe(4);
  });
});
