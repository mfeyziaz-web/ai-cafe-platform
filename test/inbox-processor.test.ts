import { describe, expect, it, vi } from "vitest";
import {
  calculateInboxRetryAt,
  processClaimedInboxUpdate,
  RetryableInboxProcessingError,
} from "../src/inbox-processor";
import type { ClaimedInboxUpdate } from "../src/inbox-lease";

const claimed = (payload: string, attempt = 1): ClaimedInboxUpdate => ({
  update_id: "123",
  payload_json: payload,
  attempt_count: attempt,
  received_at: "2026-12-28T12:00:00.000Z",
  lease_token: "lease_token_123456789",
  lease_expires_at: "2026-12-28T12:01:00.000Z",
});

const db = {} as D1Database;
const now = "2026-12-28T12:00:00.000Z";

describe("inbox processor foundation", () => {
  it("calculates capped exponential retry backoff", () => {
    expect(calculateInboxRetryAt(now, 1)).toBe("2026-12-28T12:00:05.000Z");
    expect(calculateInboxRetryAt(now, 2)).toBe("2026-12-28T12:00:10.000Z");
    expect(calculateInboxRetryAt(now, 20)).toBe("2026-12-28T12:05:00.000Z");
    expect(() => calculateInboxRetryAt(now, 0)).toThrow("invalid_inbox_attempt_count");
  });

  it("keeps malformed and unsupported updates out of completed state", async () => {
    const fail = vi.fn().mockResolvedValue(true);
    const review = vi.fn().mockResolvedValue(true);
    const commit = vi.fn();
    const dependencies = { fail, review, commit };

    const malformed = await processClaimedInboxUpdate(
      db, claimed("{bad"), { now, dependencies },
    );
    expect(malformed).toEqual({
      status: "failed", errorCode: "invalid_update_json", stateChanged: true,
    });

    const unsupported = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, future_event: {} })),
      { now, dependencies },
    );
    expect(unsupported).toEqual({
      status: "needs_review", errorCode: "unsupported_update", stateChanged: true,
    });
    expect(review).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it("fails closed when no domain handler is configured", async () => {
    const fail = vi.fn().mockResolvedValue(true);
    const review = vi.fn().mockResolvedValue(true);
    const commit = vi.fn();
    const result = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: { text: "/start" } })),
      { now, dependencies: { fail, review, commit } },
    );
    expect(result).toEqual({
      status: "needs_review", errorCode: "handler_not_configured", stateChanged: true,
    });
    expect(review).toHaveBeenCalledOnce();
    expect(fail).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("commits handler effects through the atomic inbox commit dependency", async () => {
    const effect = {} as D1PreparedStatement;
    const commit = vi.fn().mockResolvedValue("committed");
    const handler = vi.fn().mockResolvedValue({ domainEffects: [effect] });
    const result = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: { text: "/start" } })),
      {
        now,
        handlers: { message: handler },
        dependencies: { commit },
      },
    );
    expect(result).toEqual({ status: "committed" });
    expect(handler).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(
      db,
      { updateId: "123", leaseToken: "lease_token_123456789", receivedAt: claimed("").received_at },
      [effect],
    );
  });

  it("retries explicit transient handler errors and stops at the limit", async () => {
    const retry = vi.fn().mockResolvedValue(true);
    const fail = vi.fn().mockResolvedValue(true);
    const handler = vi.fn().mockRejectedValue(new RetryableInboxProcessingError());
    const handlers = { message: handler };

    const scheduled = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: {} }), 2),
      { now, handlers, dependencies: { retry, fail } },
    );
    expect(scheduled).toEqual({
      status: "retry_scheduled", nextAttemptAt: "2026-12-28T12:00:10.000Z",
    });
    expect(retry).toHaveBeenCalledOnce();
    expect(fail).not.toHaveBeenCalled();

    const exhausted = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: {} }), 5),
      { now, maxAttempts: 5, handlers, dependencies: { retry, fail } },
    );
    expect(exhausted).toEqual({
      status: "failed", errorCode: "retry_limit_reached", stateChanged: true,
    });
    expect(fail).toHaveBeenCalledOnce();
  });

  it("retries unexpected handler and D1 read failures before bounded terminal failure", async () => {
    const retry = vi.fn().mockResolvedValue(true);
    const fail = vi.fn().mockResolvedValue(true);
    const handler = vi.fn().mockRejectedValue(new Error("D1 temporarily unavailable"));
    const update = JSON.stringify({ update_id: 123, message: {} });

    const scheduled = await processClaimedInboxUpdate(
      db, claimed(update, 2),
      { now, handlers: { message: handler }, dependencies: { retry, fail } },
    );
    expect(scheduled).toEqual({
      status: "retry_scheduled", nextAttemptAt: "2026-12-28T12:00:10.000Z",
    });
    expect(retry).toHaveBeenCalledWith(
      db, "123", "lease_token_123456789",
      "2026-12-28T12:00:10.000Z", "transient_handler_error", { now },
    );
    expect(fail).not.toHaveBeenCalled();

    const exhausted = await processClaimedInboxUpdate(
      db, claimed(update, 5),
      { now, maxAttempts: 5, handlers: { message: handler }, dependencies: { retry, fail } },
    );
    expect(exhausted).toEqual({
      status: "failed", errorCode: "handler_failed", stateChanged: true,
    });
    expect(fail).toHaveBeenCalledOnce();
  });

  it("does not invoke a handler after recovered worker crashes exceed the attempt cap", async () => {
    const fail = vi.fn().mockResolvedValue(true);
    const handler = vi.fn();
    const result = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: {} }), 6),
      { now, maxAttempts: 5, handlers: { message: handler }, dependencies: { fail } },
    );

    expect(result).toEqual({
      status: "failed", errorCode: "retry_limit_reached", stateChanged: true,
    });
    expect(fail).toHaveBeenCalledWith(
      db, "123", "lease_token_123456789", "retry_limit_reached", { now },
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("bubbles up atomic commit failures so the lease can expire and recover", async () => {
    const handler = vi.fn().mockResolvedValue({ domainEffects: [] });
    const commit = vi.fn().mockRejectedValue(new Error("storage"));
    await expect(processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 123, message: {} })),
      { now, handlers: { message: handler }, dependencies: { commit } },
    )).rejects.toThrow("storage");
  });

  it("rejects mismatched update IDs before invoking a handler", async () => {
    const fail = vi.fn().mockResolvedValue(true);
    const handler = vi.fn();
    const result = await processClaimedInboxUpdate(
      db, claimed(JSON.stringify({ update_id: 124, message: {} })),
      { now, handlers: { message: handler }, dependencies: { fail } },
    );
    expect(result).toEqual({
      status: "failed", errorCode: "update_id_mismatch", stateChanged: true,
    });
    expect(handler).not.toHaveBeenCalled();
  });
});
