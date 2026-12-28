import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { commitInboxDomainEffects } from "../src/inbox-commit";

const db = (env as unknown as { DB: D1Database }).DB;

function inboxId(suffix: string): string {
  return `700000000${suffix}`;
}

async function seedInbox(updateId: string, leaseToken: string, expiresAt: string): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(`
    INSERT INTO telegram_update_inbox (
      update_id, payload_json, status, received_at, attempt_count,
      lease_token, lease_expires_at
    ) VALUES (?, '{"update_id":1}', 'processing', ?, 1, ?, ?)
  `).bind(updateId, now, leaseToken, expiresAt).run();
}

function auditEffect(updateId: string): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO audit_events (
      id, actor_id, action, entity_type, entity_id, reason, metadata_redacted, created_at
    ) VALUES (?, NULL, 'integration_test', 'test', ?, NULL, NULL, ?)
  `).bind(`integration-${updateId}`, updateId, new Date().toISOString());
}

async function countRows(table: string, updateId: string): Promise<number> {
  const result = await db.prepare(
    `SELECT COUNT(*) AS count FROM ${table} WHERE update_id = ?`,
  ).bind(updateId).first<{ count: number }>();
  return result?.count ?? 0;
}

describe("D1 integration: atomic Telegram inbox commit", () => {
  beforeEach(async () => {
    await db.prepare("DELETE FROM audit_events WHERE id LIKE 'integration-%'").run();
    await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id LIKE '700000000%'").run();
    await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id LIKE '700000000%'").run();
  });

  it("commits the domain effect, marker and inbox completion together, then clears both lease tokens", async () => {
    const updateId = inboxId("001");
    const leaseToken = "integration_lease_token_001";
    await seedInbox(updateId, leaseToken, new Date(Date.now() + 120_000).toISOString());

    await expect(commitInboxDomainEffects(db, {
      updateId,
      leaseToken,
      receivedAt: new Date().toISOString(),
    }, [auditEffect(updateId)])).resolves.toBe("committed");

    expect(await countRows("processed_telegram_updates", updateId)).toBe(1);
    expect(await db.prepare(
      "SELECT id FROM audit_events WHERE entity_id = ?",
    ).bind(updateId).first()).not.toBeNull();

    const inbox = await db.prepare(
      "SELECT status, lease_token, lease_expires_at FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; lease_token: string | null; lease_expires_at: string | null }>();
    expect(inbox).toEqual({ status: "completed", lease_token: null, lease_expires_at: null });

    const marker = await db.prepare(
      "SELECT lease_token FROM processed_telegram_updates WHERE update_id = ?",
    ).bind(updateId).first<{ lease_token: string | null }>();
    expect(marker?.lease_token).toBeNull();
  });

  it("rolls back every statement when the supplied lease token is stale", async () => {
    const updateId = inboxId("002");
    await seedInbox(updateId, "integration_lease_token_current", new Date(Date.now() + 120_000).toISOString());

    await expect(commitInboxDomainEffects(db, {
      updateId,
      leaseToken: "integration_lease_token_stale",
      receivedAt: new Date().toISOString(),
    }, [auditEffect(updateId)])).resolves.toBe("lease_lost");

    expect(await countRows("processed_telegram_updates", updateId)).toBe(0);
    expect(await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?")
      .bind(updateId).first()).toBeNull();
    const inbox = await db.prepare(
      "SELECT status, lease_token FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; lease_token: string }>();
    expect(inbox).toEqual({ status: "processing", lease_token: "integration_lease_token_current" });
  });

  it("rolls back every statement when the inbox lease has expired", async () => {
    const updateId = inboxId("003");
    const leaseToken = "integration_lease_token_expired";
    await seedInbox(updateId, leaseToken, "2000-01-01T00:00:00.000Z");

    await expect(commitInboxDomainEffects(db, {
      updateId,
      leaseToken,
      receivedAt: new Date().toISOString(),
    }, [auditEffect(updateId)])).resolves.toBe("lease_lost");

    expect(await countRows("processed_telegram_updates", updateId)).toBe(0);
    expect(await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?")
      .bind(updateId).first()).toBeNull();
    expect(await db.prepare(
      "SELECT status FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string }>()).toEqual({ status: "processing" });
  });

  it("does not commit effects when the inbox row is missing", async () => {
    const updateId = inboxId("004");
    const leaseToken = "integration_lease_token_missing";

    await expect(commitInboxDomainEffects(db, {
      updateId,
      leaseToken,
      receivedAt: new Date().toISOString(),
    }, [auditEffect(updateId)])).resolves.toBe("lease_lost");

    expect(await countRows("processed_telegram_updates", updateId)).toBe(0);
    expect(await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?")
      .bind(updateId).first()).toBeNull();
  });

  it("rolls back the marker and domain effects when a domain statement fails", async () => {
    const updateId = inboxId("005");
    const leaseToken = "integration_lease_token_domain_error";
    await seedInbox(updateId, leaseToken, new Date(Date.now() + 120_000).toISOString());

    const invalidEffect = db.prepare(`
      INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, created_at
      ) VALUES (?, NULL, NULL, 'test', ?, ?)
    `).bind(`integration-${updateId}`, updateId, new Date().toISOString());

    await expect(commitInboxDomainEffects(db, {
      updateId,
      leaseToken,
      receivedAt: new Date().toISOString(),
    }, [invalidEffect])).rejects.toThrow("inbox_domain_commit_failed");

    expect(await countRows("processed_telegram_updates", updateId)).toBe(0);
    expect(await db.prepare("SELECT id FROM audit_events WHERE entity_id = ?")
      .bind(updateId).first()).toBeNull();
    expect(await db.prepare(
      "SELECT status, lease_token FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; lease_token: string }>()).toEqual({
      status: "processing",
      lease_token: leaseToken,
    });
  });
});
