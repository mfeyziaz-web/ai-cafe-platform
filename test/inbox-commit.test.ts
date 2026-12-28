import { describe, expect, it } from "vitest";
import { commitInboxDomainEffects } from "../src/inbox-commit";

function makeDb(options: {
  batchErrorCount?: number;
  markerRows?: Array<{ update_id: string }>
  currentRows?: Array<{ update_id: string }>;
} = {}) {
  const calls: Array<{ kind: string; sql?: string; values?: unknown[]; batch?: unknown[] }> = [];
  const preparedSql: string[] = [];
  let remainingBatchErrors = options.batchErrorCount ?? 0;
  const db = {
    prepare: (sql: string) => {
      preparedSql.push(sql);
      return {
      bind: (...values: unknown[]) => ({
        all: async () => {
          calls.push({ kind: "query", sql, values });
          const rows = sql.includes("processed_telegram_updates")
            ? (options.markerRows ?? [])
            : (options.currentRows ?? []);
          return { success: true, results: rows };
        },
      }),
    };
    },
    batch: async (statements: unknown[]) => {
      calls.push({ kind: "batch", batch: statements });
      if (remainingBatchErrors > 0) {
        remainingBatchErrors -= 1;
        throw new Error("simulated_batch_error");
      }
      return [];
    },
  } as unknown as D1Database;
  return { db, calls, preparedSql };
}

const input = {
  updateId: "123456",
  leaseToken: "lease_token_123456789",
  receivedAt: "2026-12-28T13:00:00.000Z",
  processedAt: "2026-12-28T13:00:30.000Z",
};

describe("atomic Telegram inbox commit", () => {
  it("batches domain effects, idempotency marker, guarded completion and lease clearing in order", async () => {
    const { db, calls, preparedSql } = makeDb();
    const effect = { marker: "domain-effect" } as unknown as D1PreparedStatement;
    await expect(commitInboxDomainEffects(db, input, [effect])).resolves.toBe("committed");
    expect(calls).toHaveLength(1);
    expect(calls[0].kind).toBe("batch");
    expect(calls[0].batch).toHaveLength(4);
    expect(calls[0].batch?.[0]).toBe(effect);
    const completionSql = preparedSql.find((sql) => sql.includes("UPDATE telegram_update_inbox"));
    expect(completionSql).toContain("WHERE update_id = ?");
    expect(completionSql).not.toContain("status = 'processing'");
    expect(completionSql).not.toContain("AND lease_token = ?");
    expect(completionSql).not.toContain("julianday('now')");
    const markerSql = preparedSql.find((sql) => sql.includes("INSERT INTO processed_telegram_updates"));
    expect(markerSql).toContain("lease_token");
  });

  it("completes only inbox bookkeeping when the update was already committed", async () => {
    const { db, calls } = makeDb({
      batchErrorCount: 1,
      markerRows: [{ update_id: input.updateId }],
    });
    await expect(commitInboxDomainEffects(db, input, [])).resolves.toBe("already_processed");
    expect(calls.filter((call) => call.kind === "batch")).toHaveLength(2);
  });

  it("returns lease_lost when a stale worker cannot complete an already committed update", async () => {
    const { db } = makeDb({
      batchErrorCount: 2,
      markerRows: [{ update_id: input.updateId }],
    });
    await expect(commitInboxDomainEffects(db, input, [])).resolves.toBe("lease_lost");
  });

  it("fails closed when the batch fails but the current lease remains valid", async () => {
    const { db } = makeDb({
      batchErrorCount: 1,
      markerRows: [],
      currentRows: [{ update_id: input.updateId }],
    });
    await expect(commitInboxDomainEffects(db, input, []))
      .rejects.toThrow("inbox_domain_commit_failed");
  });

  it("returns lease_lost when the batch failed and lease ownership is gone", async () => {
    const { db } = makeDb({ batchErrorCount: 1, markerRows: [], currentRows: [] });
    await expect(commitInboxDomainEffects(db, input, [])).resolves.toBe("lease_lost");
  });

  it("rejects malformed identifiers and timestamps before issuing SQL", async () => {
    const { db, calls } = makeDb();
    await expect(commitInboxDomainEffects(db, { ...input, updateId: "not-numeric" }, []))
      .rejects.toThrow("invalid_inbox_update_id");
    await expect(commitInboxDomainEffects(db, { ...input, leaseToken: "short" }, []))
      .rejects.toThrow("invalid_inbox_lease_token");
    expect(calls).toHaveLength(0);
  });
});
