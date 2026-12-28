import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { processInboxBatch } from "../src/inbox-runner";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "720000000";

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM audit_events WHERE id LIKE 'runner-integration-%'").run();
  await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id LIKE ?").bind(prefix + "%").run();
}

async function seed(updateId: string): Promise<void> {
  await db.prepare("INSERT INTO telegram_update_inbox (update_id, payload_json, status, received_at, attempt_count) VALUES (?, ?, 'received', ?, 0)")
    .bind(updateId, JSON.stringify({ update_id: Number(updateId), message: { text: "/start" } }), new Date().toISOString()).run();
}

describe("D1 integration: bounded inbox runner", () => {
  beforeEach(cleanup);

  it("processes only the configured number of due updates and leaves the rest queued", async () => {
    const ids = [prefix + "001", prefix + "002", prefix + "003"];
    for (const id of ids) await seed(id);

    const result = await processInboxBatch(db, {
      maxBatchSize: 2,
      handlers: {
        message: async (_update, context) => ({
          domainEffects: [db.prepare("INSERT INTO audit_events (id, actor_id, action, entity_type, entity_id, created_at) VALUES (?, NULL, 'runner_integration', 'test', ?, ?)")
            .bind("runner-integration-" + context.updateId, context.updateId, new Date().toISOString())],
        }),
      },
    });

    expect(result.claimed).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(result.results.every((item) => item.status === "committed")).toBe(true);

    const rows = await db.prepare("SELECT update_id, status FROM telegram_update_inbox WHERE update_id LIKE ? ORDER BY update_id")
      .bind(prefix + "%").all<{ update_id: string; status: string }>();
    expect(rows.results.filter((row) => row.status === "completed")).toHaveLength(2);
    expect(rows.results.filter((row) => row.status === "received")).toHaveLength(1);

    const effects = await db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE id LIKE 'runner-integration-%'")
      .first<{ count: number }>();
    expect(effects?.count).toBe(2);
  });
});
