import { describe, expect, it, vi } from "vitest";
import {
  processInboxBatch,
  type InboxBatchRunnerOptions,
} from "../src/inbox-runner";
import type { ClaimedInboxUpdate } from "../src/inbox-lease";
import type { ProcessInboxResult } from "../src/inbox-processor";

const db = {} as D1Database;

function claimed(updateId: string): ClaimedInboxUpdate {
  return {
    update_id: updateId,
    payload_json: JSON.stringify({ update_id: Number(updateId), message: {} }),
    attempt_count: 1,
    received_at: "2026-12-28T12:00:00.000Z",
    lease_token: `runner_lease_token_${updateId}`,
    lease_expires_at: "2026-12-28T12:01:00.000Z",
  };
}

const committed: ProcessInboxResult = { status: "committed" };

describe("bounded inbox batch runner", () => {
  it("claims and processes sequentially until the queue is empty", async () => {
    const queue = [claimed("101"), claimed("102")];
    const claim = vi.fn(async () => queue.shift() ?? null);
    const process = vi.fn(async () => committed);

    const result = await processInboxBatch(db, { claim, process });

    expect(result).toEqual({
      claimed: 2,
      results: [committed, committed],
    });
    expect(claim).toHaveBeenCalledTimes(3);
    expect(process).toHaveBeenCalledTimes(2);
  });

  it("stops at the configured batch size without claiming extra work", async () => {
    const claim = vi.fn()
      .mockResolvedValueOnce(claimed("201"))
      .mockResolvedValueOnce(claimed("202"))
      .mockResolvedValueOnce(claimed("203"));
    const process = vi.fn(async () => committed);

    const result = await processInboxBatch(db, {
      maxBatchSize: 2,
      claim,
      process,
    });

    expect(result.claimed).toBe(2);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(process).toHaveBeenCalledTimes(2);
  });

  it("returns an empty result when no due update exists", async () => {
    const claim = vi.fn().mockResolvedValue(null);
    const process = vi.fn();

    await expect(processInboxBatch(db, { claim, process })).resolves.toEqual({
      claimed: 0,
      results: [],
    });
    expect(process).not.toHaveBeenCalled();
  });

  it("bubbles processor failures and does not claim another update", async () => {
    const claim = vi.fn().mockResolvedValue(claimed("301"));
    const process = vi.fn().mockRejectedValue(new Error("storage_failure"));

    await expect(processInboxBatch(db, { claim, process }))
      .rejects.toThrow("storage_failure");
    expect(claim).toHaveBeenCalledOnce();
    expect(process).toHaveBeenCalledOnce();
  });

  it("rejects unsafe batch sizes", async () => {
    const claim = vi.fn();
    const options: InboxBatchRunnerOptions = { maxBatchSize: 51, claim };

    await expect(processInboxBatch(db, options)).rejects.toThrow("invalid_inbox_batch_size");
    expect(claim).not.toHaveBeenCalled();
  });
});
