import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createTelegramFileIntake } from "../src/telegram-file-intake";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "file_intake_it_";
const stamp = "2026-12-29T10:00:00.000Z";

async function cleanup() {
  await db.prepare("DELETE FROM telegram_file_intake_sessions WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM proposals WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM conversations WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM projects WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM categories WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}
async function seed() {
  for (const [id, telegram] of [["owner0001", "992101"], ["specialist1", "992102"], ["outsider01", "992103"]]) {
    await db.prepare("INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'Test', 'active', ?, ?)")
      .bind(prefix + id, telegram, stamp, stamp).run();
  }
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'employer', ?)")
    .bind(prefix + "owner0001", stamp).run();
  await db.prepare("INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, 'specialist', ?)")
    .bind(prefix + "specialist1", stamp).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'pending', ?)")
    .bind(prefix + "verify001", prefix + "owner0001", stamp).run();
  await db.prepare("INSERT INTO categories (id, slug, name) VALUES (?, 'file-intake-test', 'Test')")
    .bind(prefix + "category").run();
  await db.prepare(`
    INSERT INTO projects (
      id, employer_user_id, category_id, title, description, budget_type,
      budget_fixed, currency, status, visibility_status, created_at, updated_at
    ) VALUES (?, ?, ?, 'Test project', 'A sufficiently long test description', 'fixed', 1000, 'EUR', 'draft', 'hidden', ?, ?)
  `).bind(prefix + "project01", prefix + "owner0001", prefix + "category", stamp, stamp).run();
}
beforeEach(async () => { await cleanup(); await seed(); });

describe("explicit Telegram file intake", () => {
  it("creates an identity-document slot only for its matching pending verification", async () => {
    const result = await createTelegramFileIntake(db, {
      id: prefix + "identity01", idempotencyKey: prefix + "identity-key",
      ownerUserId: prefix + "owner0001", kind: "identity_document",
      identityVerificationId: prefix + "verify001", now: stamp,
    });
    expect(result.status).toBe("created");
    const row = await db.prepare("SELECT archive_kind, project_id, conversation_id FROM telegram_file_intake_sessions WHERE id = ?")
      .bind(prefix + "identity01").first<{ archive_kind: string; project_id: string | null; conversation_id: string | null }>();
    expect(row).toEqual({ archive_kind: "identity_document", project_id: null, conversation_id: null });
  });

  it("creates a project attachment slot for an authorized employer", async () => {
    const result = await createTelegramFileIntake(db, {
      id: prefix + "project01", idempotencyKey: prefix + "project-key",
      ownerUserId: prefix + "owner0001", kind: "project_attachment",
      projectId: prefix + "project01", now: stamp,
    });
    expect(result.status).toBe("created");
  });

  it("rejects a project slot for a non-participant", async () => {
    await expect(createTelegramFileIntake(db, {
      id: prefix + "outsider1", idempotencyKey: prefix + "outsider-key",
      ownerUserId: prefix + "outsider01", kind: "project_attachment",
      projectId: prefix + "project01", now: stamp,
    })).rejects.toThrow();
  });

  it("rejects a mismatched identity verification", async () => {
    await expect(createTelegramFileIntake(db, {
      id: prefix + "badidentity", idempotencyKey: prefix + "bad-id-key",
      ownerUserId: prefix + "outsider01", kind: "identity_document",
      identityVerificationId: prefix + "verify001", now: stamp,
    })).rejects.toThrow();
  });

  it("allows only one active intake per owner", async () => {
    await createTelegramFileIntake(db, {
      id: prefix + "first001", idempotencyKey: prefix + "first-key",
      ownerUserId: prefix + "owner0001", kind: "identity_document",
      identityVerificationId: prefix + "verify001", now: stamp,
    });
    await expect(createTelegramFileIntake(db, {
      id: prefix + "second01", idempotencyKey: prefix + "second-key",
      ownerUserId: prefix + "owner0001", kind: "project_attachment",
      projectId: prefix + "project01", now: stamp,
    })).rejects.toThrow();
  });

  it("returns an existing session for an exact idempotent replay", async () => {
    const input = {
      id: prefix + "replay01", idempotencyKey: prefix + "replay-key",
      ownerUserId: prefix + "owner0001", kind: "project_attachment" as const,
      projectId: prefix + "project01", now: stamp,
    };
    await createTelegramFileIntake(db, input);
    expect(await createTelegramFileIntake(db, { ...input, id: prefix + "replay02" }))
      .toMatchObject({ status: "existing", id: prefix + "replay01" });
  });

  it("rejects invalid expiry and context combinations", async () => {
    await expect(createTelegramFileIntake(db, {
      id: prefix + "badexpiry", idempotencyKey: prefix + "bad-expiry-key",
      ownerUserId: prefix + "owner0001", kind: "project_attachment",
      projectId: prefix + "project01", now: stamp,
      expiresAt: "2026-12-29T10:45:00.000Z",
    })).rejects.toThrow("invalid_file_intake_expiry");
    await expect(createTelegramFileIntake(db, {
      id: prefix + "badcontext", idempotencyKey: prefix + "bad-context-key",
      ownerUserId: prefix + "owner0001", kind: "identity_document",
      projectId: prefix + "project01", identityVerificationId: prefix + "verify001", now: stamp,
    })).rejects.toThrow("invalid_identity_file_intake_context");
  });
});
