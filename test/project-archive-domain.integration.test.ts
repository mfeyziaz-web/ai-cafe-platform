import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

const db = (env as unknown as { DB: D1Database }).DB;
const stamp = "2026-12-28T20:00:00.000Z";
const prefix = "domain_it_";

async function cleanup(): Promise<void> {
  // Never clear shared/local D1 tables: remove only rows owned by this test fixture.
  for (const table of [
    "message_file_links",
    "conversation_messages",
    "conversations",
    "project_file_links",
    "proposal_negotiations",
    "proposal_versions",
    "proposals",
    "project_events",
    "projects",
    "telegram_identity_archive_files",
    "telegram_project_archive_files",
    "identity_verifications",
    "categories",
    "users",
  ]) {
    await db.prepare(`DELETE FROM ${table} WHERE id LIKE ?`).bind(prefix + "%").run();
  }
}

async function seedBase(): Promise<void> {
  for (const [id, telegramId, name] of [
    [prefix + "employer", "981001", "Employer"],
    [prefix + "specialist", "981002", "Specialist"],
    [prefix + "outsider", "981003", "Outsider"],
  ]) {
    await db.prepare(
      "INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
    ).bind(id, telegramId, name, stamp, stamp).run();
  }

  await db.prepare(
    "INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)",
  ).bind(prefix + "verification-employer", prefix + "employer", stamp).run();
  await db.prepare(
    "INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'approved', ?)",
  ).bind(prefix + "verification-specialist", prefix + "specialist", stamp).run();

  await db.prepare(
    "INSERT INTO categories (id, slug, name) VALUES (?, ?, ?)",
  ).bind(prefix + "category", prefix + "category", "Test category").run();

  await db.prepare(
    `INSERT INTO projects (
      id, employer_user_id, category_id, title, description, budget_type,
      budget_fixed, currency, created_at, updated_at
    ) VALUES (?, ?, ?, 'Test project', 'Test description', 'fixed', 1000, 'USD', ?, ?)`,
  ).bind(prefix + "project", prefix + "employer", prefix + "category", stamp, stamp).run();

  await db.prepare(
    `INSERT INTO proposals (
      id, project_id, specialist_user_id, price_amount, currency,
      estimated_duration_value, estimated_duration_unit, created_at, updated_at
    ) VALUES (?, ?, ?, 900, 'USD', 2, 'day', ?, ?)`,
  ).bind(prefix + "proposal", prefix + "project", prefix + "specialist", stamp, stamp).run();

  await db.prepare(
    `INSERT INTO conversations (
      id, project_id, employer_user_id, specialist_user_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(prefix + "conversation", prefix + "project", prefix + "employer", prefix + "specialist", stamp, stamp).run();
}

beforeEach(async () => {
  await cleanup();
  await seedBase();
});

describe("D1 integration: archive separation and domain constraints", () => {
  it("binds identity archive metadata to the matching user's verification only", async () => {
    await expect(db.prepare(
      `INSERT INTO telegram_identity_archive_files (
        id, owner_user_id, identity_verification_id, telegram_file_id,
        telegram_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      prefix + "identity-bad",
      prefix + "specialist",
      prefix + "verification-employer",
      "file_identity_bad",
      "message_identity_bad",
      stamp,
    ).run()).rejects.toThrow();

    await db.prepare(
      `INSERT INTO telegram_identity_archive_files (
        id, owner_user_id, identity_verification_id, telegram_file_id,
        telegram_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      prefix + "identity-good",
      prefix + "employer",
      prefix + "verification-employer",
      "file_identity_good",
      "message_identity_good",
      stamp,
    ).run();

    const count = await db.prepare(
      "SELECT COUNT(*) AS count FROM telegram_identity_archive_files WHERE id = ?",
    ).bind(prefix + "identity-good").first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("allows only project archive files in project links, never identity archive files", async () => {
    await db.prepare(
      `INSERT INTO telegram_project_archive_files (
        id, archive_kind, owner_user_id, telegram_file_id,
        telegram_message_id, created_at
      ) VALUES (?, 'project_attachment', ?, ?, ?, ?)`,
    ).bind(
      prefix + "project-file",
      prefix + "employer",
      "file_project",
      "message_project",
      stamp,
    ).run();

    await db.prepare(
      `INSERT INTO telegram_identity_archive_files (
        id, owner_user_id, identity_verification_id, telegram_file_id,
        telegram_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      prefix + "identity-file",
      prefix + "employer",
      prefix + "verification-employer",
      "file_identity",
      "message_identity",
      stamp,
    ).run();

    await db.prepare(
      `INSERT INTO project_file_links (
        id, project_id, archive_file_id, uploaded_by_user_id, purpose, created_at
      ) VALUES (?, ?, ?, ?, 'attachment', ?)`,
    ).bind(
      prefix + "project-link",
      prefix + "project",
      prefix + "project-file",
      prefix + "employer",
      stamp,
    ).run();

    await expect(db.prepare(
      `INSERT INTO project_file_links (
        id, project_id, archive_file_id, uploaded_by_user_id, purpose, created_at
      ) VALUES (?, ?, ?, ?, 'attachment', ?)`,
    ).bind(
      prefix + "identity-link",
      prefix + "project",
      prefix + "identity-file",
      prefix + "employer",
      stamp,
    ).run()).rejects.toThrow();
  });

  it("rejects conversation messages and negotiations from non-participants", async () => {
    await expect(db.prepare(
      `INSERT INTO conversation_messages (
        id, conversation_id, sender_user_id, message_type, body_text, created_at
      ) VALUES (?, ?, ?, 'text', 'forbidden', ?)`,
    ).bind(
      prefix + "outsider-message",
      prefix + "conversation",
      prefix + "outsider",
      stamp,
    ).run()).rejects.toThrow();

    await expect(db.prepare(
      `INSERT INTO proposal_negotiations (
        id, proposal_id, requested_by_user_id, change_type, request_json, created_at
      ) VALUES (?, ?, ?, 'price', '{"amount":1}', ?)`,
    ).bind(
      prefix + "outsider-negotiation",
      prefix + "proposal",
      prefix + "outsider",
      stamp,
    ).run()).rejects.toThrow();

    await db.prepare(
      `INSERT INTO conversation_messages (
        id, conversation_id, sender_user_id, message_type, body_text, created_at
      ) VALUES (?, ?, ?, 'text', 'allowed', ?)`,
    ).bind(
      prefix + "specialist-message",
      prefix + "conversation",
      prefix + "specialist",
      stamp,
    ).run();
  });
});
