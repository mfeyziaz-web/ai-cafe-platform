import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createProjectDraft } from "../src/project-drafts";
import { submitProjectForReview } from "../src/project-review";
import { decideProjectModeration } from "../src/project-moderation";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "project_moderation_it_";
const now = "2026-12-29T12:00:00.000Z";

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
    VALUES (?, '981993', 'Moderation Employer', 'active', ?, ?)
  `).bind(prefix + "employer", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
    .bind(prefix + "employer", now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)")
    .bind(prefix + "verification", prefix + "employer", now).run();
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '981994', 'Moderation Manager', 'active', ?, ?)
  `).bind(prefix + "manager", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'manager', ?)")
    .bind(prefix + "manager", now).run();
  await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Test', 1)")
    .bind(prefix + "category", prefix + "category").run();

  await createProjectDraft(db, {
    id: prefix + "project", eventId: prefix + "created",
    employerUserId: prefix + "employer", categoryId: prefix + "category",
    title: "Moderation test project",
    description: "A project with enough detail to enter the moderation queue.",
    budget: { type: "negotiable" }, currency: "EUR", now,
  });
  await submitProjectForReview(db, {
    projectId: prefix + "project", eventId: prefix + "submitted",
    employerUserId: prefix + "employer", now,
  });
}

describe("D1 integration: administrator project moderation decision", () => {
  beforeEach(async () => { await cleanup(); await seed(); });

  it("records approval but keeps the project hidden and awaiting separate publication", async () => {
    await expect(decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "approved",
      actorUserId: prefix + "manager", decision: "approved", now,
    })).resolves.toEqual({
      projectId: prefix + "project", decision: "approved", status: "pending_review",
    });
    const project = await db.prepare("SELECT status, visibility_status, published_at FROM projects WHERE id = ?")
      .bind(prefix + "project").first();
    expect(project).toEqual({ status: "pending_review", visibility_status: "hidden", published_at: null });
    const row = await db.prepare("SELECT decision, decided_by_user_id FROM project_moderation_decisions WHERE project_id = ?")
      .bind(prefix + "project").first();
    expect(row).toEqual({ decision: "approved", decided_by_user_id: prefix + "manager" });
  });

  it("rejects a project with a reason and keeps it hidden", async () => {
    await expect(decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "rejected",
      actorUserId: prefix + "manager", decision: "rejected",
      reason: "Missing required project details", now,
    })).resolves.toEqual({
      projectId: prefix + "project", decision: "rejected", status: "rejected",
    });
    const project = await db.prepare("SELECT status, visibility_status FROM projects WHERE id = ?")
      .bind(prefix + "project").first();
    expect(project).toEqual({ status: "rejected", visibility_status: "hidden" });
  });

  it("requires a non-empty bounded reason for rejection", async () => {
    await expect(decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "no-reason",
      actorUserId: prefix + "manager", decision: "rejected", now,
    })).rejects.toThrow("project_rejection_reason_required");
  });

  it("does not allow an employer to moderate a project", async () => {
    await expect(decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "unauthorized",
      actorUserId: prefix + "employer", decision: "approved", now,
    })).rejects.toThrow("project_moderation_not_authorized_or_conflict");
    const row = await db.prepare("SELECT status FROM projects WHERE id = ?")
      .bind(prefix + "project").first<{ status: string }>();
    expect(row?.status).toBe("pending_review");
  });

  it("rejects duplicate decisions without creating another event", async () => {
    await decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "first",
      actorUserId: prefix + "manager", decision: "approved", now,
    });
    await expect(decideProjectModeration(db, {
      projectId: prefix + "project", decisionId: prefix + "second",
      actorUserId: prefix + "manager", decision: "approved", now,
    })).rejects.toThrow("project_moderation_not_authorized_or_conflict");
    const count = await db.prepare("SELECT COUNT(*) AS count FROM project_events WHERE project_id = ?")
      .bind(prefix + "project").first<{ count: number }>();
    expect(count?.count).toBe(3);
  });
});
