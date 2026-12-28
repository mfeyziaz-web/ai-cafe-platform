import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/retention";

function makeDb(options: { success?: boolean; changes?: number } = {}) {
  let statement = "";
  const db = {
    prepare: (query: string) => {
      statement = query;
      return {
        run: async () => ({
          success: options.success ?? true,
          meta: { changes: options.changes ?? 0 },
        }),
      };
    },
  } as unknown as D1Database;

  return { db, getStatement: () => statement };
}

describe("Telegram payload retention worker", () => {
  it("clears only expired raw payloads and preserves inbox metadata rows", async () => {
    const { db, getStatement } = makeDb({ changes: 3 });
    const env: Env = { DB: db };

    await worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController,
      env,
      {} as ExecutionContext,
    );

    const sql = getStatement().replace(/\s+/g, " ").trim();
    expect(sql).toContain("UPDATE telegram_update_inbox");
    expect(sql).toContain("SET payload_json = ''");
    expect(sql).toContain("payload_json <> ''");
    expect(sql).toContain("julianday(received_at) <= julianday('now', '-24 hours')");
    expect(sql).not.toContain("DELETE");
    expect(sql).not.toContain("status =");
  });

  it("fails closed when the staging D1 binding is missing", async () => {
    await expect(
      worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController,
        {},
        {} as ExecutionContext,
      ),
    ).rejects.toThrow("retention_database_unavailable");
  });

  it("surfaces a failed D1 purge so the next scheduled run can retry", async () => {
    const { db } = makeDb({ success: false });
    await expect(
      worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController,
        { DB: db },
        {} as ExecutionContext,
      ),
    ).rejects.toThrow("retention_purge_failed");
  });
});
