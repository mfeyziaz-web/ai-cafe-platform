import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createProjectDraft } from "../src/project-drafts";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "project_draft_it_";
const now = "2026-12-29T10:00:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM project_events WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM projects WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}

async function seed(approved = true, active = true): Promise<void> {
  await db.prepare(`
    INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at)
    VALUES (?, '981991', 'Draft Employer', ?, ?, ?)
  `).bind(prefix + "employer", active ? "active" : "pending", now, now).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
    .bind(prefix + "employer", now).run();
  await db.prepare(`
    INSERT INTO identity_verifications (id, user_id, status, created_at)
    VALUES (?, ?, ?, ?)
  `).bind(prefix + "verification", prefix + "employer", approved ? "approved" : "pending", now).run();
  await db.prepare("INSERT INTO categories (id, slug, name, is_active) VALUES (?, ?, 'Test', 1)")
    .bind(prefix + "category", prefix + "category").run();
}

function input() {
  return {
    id: prefix + "project",
    eventId: prefix + "event",
    employerUserId: prefix + "employer",
    categoryId: prefix + "category",
    title: "Build a small website",
    description: "I need a responsive website with a few informational pages.",
    expectedDeliverables: "Responsive website and source files",
    budget: { type: "range" as const, min: 100, max: 250 },
    currency: "USD",
    dueAt: "2027-01-20T10:00:00.000Z",
    now,
  };
}

describe("D1 integration: verified project draft creation", () => {
  beforeEach(cleanup);

  it("creates a hidden draft and its audit event atomically for an eligible employer", async () => {
    await seed();
    await expect(createProjectDraft(db, input())).resolves.toEqual({
      projectId: prefix + "project",
      status: "draft",
    });

    const project = await db.prepare(
      "SELECT status, visibility_status, budget_type, budget_min, budget_max FROM projects WHERE id = ?",
    ).bind(prefix + "project").first();
    expect(project).toEqual({
      status: "draft",
      visibility_status: "hidden",
      budget_type: "range",
      budget_min: 100,
      budget_max: 250,
    });

    const event = await db.prepare(
      "SELECT event_type, actor_user_id FROM project_events WHERE id = ?",
    ).bind(prefix + "event").first();
    expect(event).toEqual({
      event_type: "project_draft_created",
      actor_user_id: prefix + "employer",
    });
  });

  it("rejects users without approved identity verification", async () => {
    await seed(false);
    await expect(createProjectDraft(db, input())).rejects.toThrow(
      "project_creation_not_authorized_or_conflict",
    );
    const row = await db.prepare("SELECT COUNT(*) AS count FROM projects WHERE id = ?")
      .bind(prefix + "project").first<{ count: number }>();
    expect(row?.count).toBe(0);
  });

  it("rejects inactive users", async () => {
    await seed(true, false);
    await expect(createProjectDraft(db, input())).rejects.toThrow(
      "project_creation_not_authorized_or_conflict",
    );
  });

  it("rejects malformed budgets before touching D1", async () => {
    await seed();
    await expect(createProjectDraft(db, {
      ...input(),
      budget: { type: "range", min: 500, max: 100 },
    })).rejects.toThrow("invalid_project_budget");
  });

  it("does not create duplicate project IDs or audit events", async () => {
    await seed();
    await createProjectDraft(db, input());
    await expect(createProjectDraft(db, input())).rejects.toThrow();
    const events = await db.prepare("SELECT COUNT(*) AS count FROM project_events WHERE project_id = ?")
      .bind(prefix + "project").first<{ count: number }>();
    expect(events?.count).toBe(1);
  });
});
