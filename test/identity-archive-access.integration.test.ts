import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { authorizeIdentityArchiveAccess } from "../src/identity-archive-access";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "identity_access_it_";
const stamp = "2026-12-28T20:30:00.000Z";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM audit_events WHERE entity_type = 'identity_archive' AND created_at = ?").bind(stamp).run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}

async function seedUser(
  suffix: string,
  telegramId: string,
  status: "pending" | "active" | "suspended" | "anonymized",
  role?: "super_admin" | "manager",
): Promise<void> {
  const userId = prefix + suffix;
  await db.prepare(
    "INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(userId, telegramId, suffix, status, stamp, stamp).run();

  if (role) {
    await db.prepare(
      "INSERT INTO user_roles (user_id, role, granted_at) VALUES (?, ?, ?)",
    ).bind(userId, role, stamp).run();
  }
}

async function latestAudit() {
  return db.prepare(
    "SELECT actor_id, action, reason, metadata_redacted FROM audit_events WHERE entity_type = 'identity_archive' AND created_at = ? ORDER BY id DESC LIMIT 1",
  ).bind(stamp).first<{
    actor_id: string | null;
    action: string;
    reason: string | null;
    metadata_redacted: string | null;
  }>();
}

beforeEach(cleanup);

describe("D1 integration: identity archive authorization", () => {
  it("allows an active super_admin and records a minimal grant audit", async () => {
    await seedUser("admin", "991001", "active", "super_admin");

    const result = await authorizeIdentityArchiveAccess(db, "991001", stamp);

    expect(result).toEqual({ allowed: true, actorUserId: prefix + "admin" });
    expect(await latestAudit()).toEqual({
      actor_id: prefix + "admin",
      action: "identity_archive_access_granted",
      reason: null,
      metadata_redacted: null,
    });
  });

  it("denies an active manager and records the denial", async () => {
    await seedUser("manager", "991002", "active", "manager");

    const result = await authorizeIdentityArchiveAccess(db, "991002", stamp);

    expect(result).toEqual({ allowed: false, reason: "insufficient_role" });
    expect(await latestAudit()).toEqual({
      actor_id: prefix + "manager",
      action: "identity_archive_access_denied",
      reason: "insufficient_role",
      metadata_redacted: null,
    });
  });

  it("denies an inactive super_admin", async () => {
    await seedUser("suspended", "991003", "suspended", "super_admin");

    expect(await authorizeIdentityArchiveAccess(db, "991003", stamp)).toEqual({
      allowed: false,
      reason: "account_inactive",
    });
    expect((await latestAudit())?.action).toBe("identity_archive_access_denied");
  });

  it("denies unknown Telegram users without recording their Telegram ID", async () => {
    expect(await authorizeIdentityArchiveAccess(db, "991004", stamp)).toEqual({
      allowed: false,
      reason: "user_not_found",
    });
    expect(await latestAudit()).toEqual({
      actor_id: null,
      action: "identity_archive_access_denied",
      reason: "user_not_found",
      metadata_redacted: null,
    });
  });

  it("fails closed when audit persistence fails", async () => {
    const failingDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({ id: prefix + "admin", status: "active" }),
          run: async () => { throw new Error("audit unavailable"); },
        }),
      }),
    } as unknown as D1Database;

    expect(await authorizeIdentityArchiveAccess(failingDb, "991005", stamp)).toEqual({
      allowed: false,
      reason: "authorization_unavailable",
    });
  });
});
