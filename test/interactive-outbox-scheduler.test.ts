import { describe, expect, it, vi } from "vitest";
import { runInteractiveOutboxBatch, runInteractiveOutboxIfConfigured } from "../src/interactive-outbox-scheduler";
import type { InteractiveOutboxDeliveryResult } from "../src/interactive-outbox-delivery";

const sent = (id: string): InteractiveOutboxDeliveryResult => ({ status: "sent", outboxId: id });

describe("interactive outbox scheduled batch", () => {
  it("is disabled by default and never invokes the delivery callback", async () => {
    const deliverOne = vi.fn();
    await expect(runInteractiveOutboxBatch(false, deliverOne)).resolves.toEqual({
      status: "disabled",
      results: [],
    });
    expect(deliverOne).not.toHaveBeenCalled();
  });

  it("stops cleanly when the queue is idle", async () => {
    const deliverOne = vi.fn()
      .mockResolvedValueOnce(sent("one"))
      .mockResolvedValueOnce({ status: "idle" } satisfies InteractiveOutboxDeliveryResult);
    await expect(runInteractiveOutboxBatch(true, deliverOne, 5)).resolves.toEqual({
      status: "completed",
      results: [sent("one")],
    });
    expect(deliverOne).toHaveBeenCalledTimes(2);
  });

  it("never exceeds the configured batch cap", async () => {
    const deliverOne = vi.fn()
      .mockResolvedValue(sent("sent"));
    const result = await runInteractiveOutboxBatch(true, deliverOne, 3);
    expect(result.status).toBe("completed");
    expect(result.results).toHaveLength(3);
    expect(deliverOne).toHaveBeenCalledTimes(3);
  });

  it("stops immediately on an ambiguous result", async () => {
    const deliverOne = vi.fn()
      .mockResolvedValueOnce({ status: "unknown", outboxId: "uncertain", errorCode: "transport_outcome_unknown" } satisfies InteractiveOutboxDeliveryResult)
      .mockResolvedValue(sent("must-not-run"));
    const result = await runInteractiveOutboxBatch(true, deliverOne, 5);
    expect(result.status).toBe("stopped");
    expect(result.results).toHaveLength(1);
    expect(deliverOne).toHaveBeenCalledTimes(1);
  });

  it("stops immediately when the lease is lost", async () => {
    const deliverOne = vi.fn()
      .mockResolvedValueOnce({ status: "lease_lost", outboxId: "lost" } satisfies InteractiveOutboxDeliveryResult)
      .mockResolvedValue(sent("must-not-run"));
    const result = await runInteractiveOutboxBatch(true, deliverOne, 5);
    expect(result.status).toBe("stopped");
    expect(deliverOne).toHaveBeenCalledTimes(1);
  });

  it("rejects unsafe batch sizes", async () => {
    await expect(runInteractiveOutboxBatch(true, vi.fn(), 0)).rejects.toThrow(
      "invalid_interactive_outbox_batch_size",
    );
    await expect(runInteractiveOutboxBatch(true, vi.fn(), 11)).rejects.toThrow(
      "invalid_interactive_outbox_batch_size",
    );
  });
});

describe("interactive outbox activation gate", () => {
  it.each([
    [undefined, "bot-token", "missing feature flag"],
    ["false", "bot-token", "explicitly disabled feature flag"],
    ["true", undefined, "missing bot token"],
    ["true", "", "empty bot token"],
    ["true", "   ", "blank bot token"],
  ] as const)("does not invoke delivery for %s / %s (%s)", async (flag, token, _reason) => {
    const run = vi.fn(async () => undefined);
    await expect(runInteractiveOutboxIfConfigured(flag, token, run)).resolves.toEqual({
      status: "disabled",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("invokes delivery only when the exact opt-in flag and a token are present", async () => {
    const run = vi.fn(async () => undefined);
    await expect(runInteractiveOutboxIfConfigured("true", "test-token", run)).resolves.toEqual({
      status: "enabled",
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("test-token");
  });
});
