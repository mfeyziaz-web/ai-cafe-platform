import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  processClaimedInboxUpdate,
  RetryableInboxProcessingError,
} from "../src/inbox-processor";
import { claimNextInboxUpdate } from "../src/inbox-lease";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "710000000";

async function seedInbox(updateId: string, payload: string): Promise<void> {
  await db.prepare(`
    INSERT INTO telegram_update_inbox (
      update_id, payload_json, status, received_at, attempt_count
    ) VALUES (?, ?, 'received', ?, 0)
  `).bind(updateId, payload, new Date().toISOString()).run();
}

async function readInbox(updateId: string): Promise<{
  status: string;
  attempt_count: number;
  error_code: string | null;
  next_attempt_at: string | null;
  lease_token: string | null;
}> {
  const row = await db.prepare(`
    SELECT status, attempt_count, error_code, next_attempt_at, lease_token
    FROM telegram_update_inbox WHERE update_id = ?
  `).bind(updateId).first<{
    status: string;
    attempt_count: number;
    error_code: string | null;
    next_attempt_at: string | null;
    lease_token: string | null;
  }>();
  if (!row) throw new Error("integration_inbox_row_missing");
  return row;
}

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM audit_events WHERE id LIKE 'processor-integration-%'").run();
  await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id LIKE ?").bind(`${prefix}%`).run();
  await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id LIKE ?").bind(`${prefix}%`).run();
}

describe("D1 integration: inbox processor", () => {
  beforeEach(cleanup);

  it("runs a configured handler and atomically commits its effect with inbox completion", async () => {
    const updateId = `${prefix}001`;
    await seedInbox(updateId, JSON.stringify({
      update_id: Number(updateId),
      message: { text: "/start" },
    }));

    const claimed = await claimNextInboxUpdate(db, {
      leaseToken: "processor_integration_lease_001",
    });
    expect(claimed?.update_id).toBe(updateId);
    if (!claimed) throw new Error("integration_claim_missing");

    const handler = async () => ({
      domainEffects: [db.prepare(`
        INSERT INTO audit_events (
          id, actor_id, action, entity_type, entity_id, created_at
        ) VALUES (?, NULL, 'processor_integration', 'test', ?, ?)
      `).bind(`processor-integration-${updateId}`, updateId, new Date().toISOString())],
    });

    await expect(processClaimedInboxUpdate(db, claimed, {
      handlers: { message: handler },
    })).resolves.toEqual({ status: "committed" });

    expect(await readInbox(updateId)).toMatchObject({
      status: "completed",
      lease_token: null,
      error_code: null,
    });
    expect(await db.prepare(
      "SELECT update_id FROM processed_telegram_updates WHERE update_id = ?",
    ).bind(updateId).first()).not.toBeNull();
    expect(await db.prepare(
      "SELECT id FROM audit_events WHERE id = ?",
    ).bind(`processor-integration-${updateId}`).first()).not.toBeNull();
  });

  it("persists a future retry schedule only for explicitly retryable handler errors", async () => {
    const updateId = `${prefix}002`;
    await seedInbox(updateId, JSON.stringify({
      update_id: Number(updateId),
      message: { text: "/start" },
    }));

    const claimed = await claimNextInboxUpdate(db, {
      leaseToken: "processor_integration_lease_002",
    });
    if (!claimed) throw new Error("integration_claim_missing");

    const handler = async (): Promise<never> => {
      throw new RetryableInboxProcessingError();
    };
    const result = await processClaimedInboxUpdate(db, claimed, {
      handlers: { message: handler },
    });

    expect(result.status).toBe("retry_scheduled");
    const row = await readInbox(updateId);
    expect(row.status).toBe("received");
    expect(row.attempt_count).toBe(1);
    expect(row.error_code).toBe("transient_handler_error");
    expect(row.next_attempt_at).not.toBeNull();
    expect(Date.parse(row.next_attempt_at!)).toBeGreaterThan(Date.now());
    expect(row.lease_token).toBeNull();
  });

  it("marks malformed payload failed without creating a processed marker", async () => {
    const updateId = `${prefix}003`;
    await seedInbox(updateId, "{malformed");

    const claimed = await claimNextInboxUpdate(db, {
      leaseToken: "processor_integration_lease_003",
    });
    if (!claimed) throw new Error("integration_claim_missing");

    await expect(processClaimedInboxUpdate(db, claimed)).resolves.toMatchObject({
      status: "failed",
      errorCode: "invalid_update_json",
      stateChanged: true,
    });

    expect(await readInbox(updateId)).toMatchObject({
      status: "failed",
      error_code: "invalid_update_json",
      lease_token: null,
    });
    expect(await db.prepare(
      "SELECT update_id FROM processed_telegram_updates WHERE update_id = ?",
    ).bind(updateId).first()).toBeNull();
  });

  it("fails closed for a recognized update without a registered handler", async () => {
    const updateId = `${prefix}004`;
    await seedInbox(updateId, JSON.stringify({
      update_id: Number(updateId),
      message: { text: "/start" },
    }));

    const claimed = await claimNextInboxUpdate(db, {
      leaseToken: "processor_integration_lease_004",
    });
    if (!claimed) throw new Error("integration_claim_missing");

    await expect(processClaimedInboxUpdate(db, claimed)).resolves.toMatchObject({
      status: "needs_review",
      errorCode: "handler_not_configured",
      stateChanged: true,
    });
    expect(await readInbox(updateId)).toMatchObject({
      status: "needs_review",
      error_code: "handler_not_configured",
    });
  });
});
