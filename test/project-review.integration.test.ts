import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createProjectDraft } from "../src/project-drafts";
import { submitProjectForReview } from "../src/project-review";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "project_review_it_";
const now = "2026-12-29T11:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM project_events WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM projects WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}

async function seed(): Promise<void> {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '981992', 'Review Employer', 'active', ?, ?)
  `).bind(prefix + "employer", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
    .bind(prefix + "employer", now).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)")
    .bind(prefix + "verification", prefix + "employer", now).run();
  await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Test', 1)")
    .bind(prefix + "category", prefix + "category").run();
  await createProjectDraft(db, {
    id: prefix + "project", eventId: prefix + "created",
    employerUserId: prefix + "employer", categoryId: prefix + "category",
    title: "Prepare reviewable project", description: "A sufficiently detailed project description for review.",
    budget: { type: "negotiable" }, currency: "EUR", now,
  });
}

describe("D1 integration: project review submission", () => {
  beforeEach(async () => { await cleanup(); await seed(); });

  it("submits a private draft to moderation without publishing it", async () => {
    await expect(submitProjectForReview(db, {
      projectId: prefix + "project", eventId: prefix + "submitted",
      employerUserId: prefix + "employer", now,
    })).resolves.toEqual({ projectId: prefix + "project", status: "pending_review" });

    const project = await db.prepare("SELECT status, visibility_status FROM projects WHERE id = ?")
      .bind(prefix + "project").first();
    expect(project).toEqual({ status: "pending_review", visibility_status: "hidden" });
    const event = await db.prepare("SELECT event_type FROM project_events WHERE id = ?")
      .bind(prefix + "submitted").first<{ event_type: string }>();
    expect(event?.event_type).toBe("project_submitted_for_review");
  });

  it("rejects a different user and leaves the draft unchanged", async () => {
    await expect(submitProjectForReview(db, {
      projectId: prefix + "project", eventId: prefix + "wrong-actor",
      employerUserId: prefix + "intruder", now,
    })).rejects.toThrow("project_review_submission_not_authorized_or_conflict");
    const row = await db.prepare("SELECT status FROM projects WHERE id = ?")
      .bind(prefix + "project").first<{ status: string }>();
    expect(row?.status).toBe("draft");
  });

  it("rejects duplicate submission and does not create another event", async () => {
    await submitProjectForReview(db, {
      projectId: prefix + "project", eventId: prefix + "submitted",
      employerUserId: prefix + "employer", now,
    });
    await expect(submitProjectForReview(db, {
      projectId: prefix + "project", eventId: prefix + "submitted-again",
      employerUserId: prefix + "employer", now,
    })).rejects.toThrow("project_review_submission_not_authorized_or_conflict");
    const events = await db.prepare("SELECT COUNT(*) AS count FROM project_events WHERE project_id = ?")
      .bind(prefix + "project").first<{ count: number }>();
    expect(events?.count).toBe(2);
  });
});
