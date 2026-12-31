import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { claimNextInboxUpdate } from "../src/inbox-lease";
import { processClaimedInboxUpdate } from "../src/inbox-processor";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "730000000";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM audit_events WHERE id LIKE 'fence-integration-%'").run();
  await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id LIKE ?").bind(prefix + "%").run();
}

async function seed(updateId: string): Promise<void> {
  await db.prepare(`
    INSERT INTO telegram_update_inbox (
      update_id, payload_json, status, received_at, attempt_count
    ) VALUES (?, ?, 'received', ?, 0)
  `).bind(
    updateId,
    JSON.stringify({ update_id: Number(updateId), message: { text: "/start" } }),
    new Date().toISOString(),
  ).run();
}

describe("D1 integration: inbox concurrency and lease fencing", () => {
  beforeEach(cleanup);

  it("allows only one of two concurrent workers to claim the same update", async () => {
    const updateId = prefix + "001";
    await seed(updateId);

    const [first, second] = await Promise.all([
      claimNextInboxUpdate(db, { leaseToken: "concurrent_worker_lease_001" }),
      claimNextInboxUpdate(db, { leaseToken: "concurrent_worker_lease_002" }),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    const winner = first ?? second;
    expect(winner?.update_id).toBe(updateId);
    const row = await db.prepare(
      "SELECT status, attempt_count, lease_token FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; attempt_count: number; lease_token: string | null }>();
    expect(row?.status).toBe("processing");
    expect(row?.attempt_count).toBe(1);
    expect(row?.lease_token).toBe(winner?.lease_token);
  });

  it("rejects all handler effects when the lease expires while the handler is running", async () => {
    const updateId = prefix + "002";
    await seed(updateId);
    const claimed = await claimNextInboxUpdate(db, {
      leaseToken: "mid_handler_expiry_lease_001",
      leaseDurationMs: 60_000,
    });
    expect(claimed?.update_id).toBe(updateId);
    if (!claimed) throw new Error("lease_fence_claim_missing");

    const result = await processClaimedInboxUpdate(db, claimed, {
      handlers: {
        message: async () => {
          await db.prepare(
            "UPDATE telegram_update_inbox SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE update_id = ? AND lease_token = ?",
          ).bind(updateId, claimed.lease_token).run();
          return {
            domainEffects: [db.prepare(`
              INSERT INTO audit_events (
                id, actor_id, action, entity_type, entity_id, created_at
              ) VALUES (?, NULL, 'lease_fence_integration', 'test', ?, ?)
            `).bind("fence-integration-" + updateId, updateId, new Date().toISOString())],
          };
        },
      },
    });

    expect(result).toEqual({ status: "lease_lost" });
    expect(await db.prepare(
      "SELECT id FROM audit_events WHERE id = ?",
    ).bind("fence-integration-" + updateId).first()).toBeNull();
    expect(await db.prepare(
      "SELECT update_id FROM processed_telegram_updates WHERE update_id = ?",
    ).bind(updateId).first()).toBeNull();
    const row = await db.prepare(
      "SELECT status, lease_token FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; lease_token: string | null }>();
    expect(row).toMatchObject({ status: "processing", lease_token: claimed.lease_token });
  });
});
