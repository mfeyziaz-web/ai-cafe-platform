import type { ClaimedInboxUpdate } from "./inbox-lease";
import { commitInboxDomainEffects, type InboxCommitResult } from "./inbox-commit";
import { failInboxUpdate, moveInboxUpdateToReview, retryInboxUpdate } from "./inbox-lease";
import { classifyTelegramUpdate, type TelegramUpdateKind } from "./telegram-update";

export class RetryableInboxProcessingError extends Error {
  constructor() {
    super("retryable_inbox_processing_error");
    this.name = "RetryableInboxProcessingError";
  }
}

export interface InboxHandlerContext {
  updateId: string;
  receivedAt: string;
}

export interface InboxHandlerResult {
  /** Prepared statements built only by trusted server-side handler code. */
  domainEffects: D1PreparedStatement[];
}

export type InboxUpdateHandler = (
  update: Record<string, unknown>,
  context: InboxHandlerContext,
) => Promise<InboxHandlerResult>;

export interface InboxProcessorDependencies {
  commit: (
    db: D1Database,
    input: { updateId: string; leaseToken: string; receivedAt: string },
    effects: D1PreparedStatement[],
  ) => Promise<InboxCommitResult>;
  retry: (
    db: D1Database,
    updateId: string,
    leaseToken: string,
    nextAttemptAt: string,
    errorCode: string,
    options?: { now?: string },
  ) => Promise<boolean>;
  fail: (
    db: D1Database,
    updateId: string,
    leaseToken: string,
    errorCode: string,
    options?: { now?: string },
  ) => Promise<boolean>;
  review: (
    db: D1Database,
    updateId: string,
    leaseToken: string,
    errorCode: string,
    options?: { now?: string },
  ) => Promise<boolean>;
}

export interface ProcessInboxOptions {
  now?: string;
  maxAttempts?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  handlers?: Partial<Record<TelegramUpdateKind, InboxUpdateHandler>>;
  dependencies?: Partial<InboxProcessorDependencies>;
}

export type ProcessInboxResult =
  | { status: "committed" | "already_processed" | "lease_lost" }
  | { status: "retry_scheduled"; nextAttemptAt: string }
  | { status: "failed"; errorCode: string; stateChanged: boolean }
  | { status: "needs_review"; errorCode: string; stateChanged: boolean };

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_RETRY_DELAY_MS = 5_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 5 * 60_000;

function validNow(value?: string): string {
  const parsed = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_inbox_processor_timestamp");
  return new Date(parsed).toISOString();
}

export function calculateInboxRetryAt(
  now: string,
  attemptCount: number,
  baseDelayMs = DEFAULT_BASE_RETRY_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
): string {
  const timestamp = Date.parse(now);
  if (!Number.isFinite(timestamp)) throw new Error("invalid_inbox_processor_timestamp");
  if (!Number.isInteger(attemptCount) || attemptCount < 1) {
    throw new Error("invalid_inbox_attempt_count");
  }
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 1 ||
      !Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new Error("invalid_inbox_retry_backoff");
  }
  const exponent = Math.min(attemptCount - 1, 30);
  const delay = Math.min(baseDelayMs * 2 ** exponent, maxDelayMs);
  return new Date(timestamp + delay).toISOString();
}

/**
 * Processes exactly one already-claimed update. This function never claims work
 * itself and never performs Telegram network calls. Handler statements and the
 * processed marker/inbox completion are committed together by D1 batch.
 */
export async function processClaimedInboxUpdate(
  db: D1Database,
  claimed: ClaimedInboxUpdate,
  options: ProcessInboxOptions = {},
): Promise<ProcessInboxResult> {
  const now = validNow(options.now);
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new Error("invalid_inbox_max_attempts");
  }

  const dependencies: InboxProcessorDependencies = {
    commit: options.dependencies?.commit ?? commitInboxDomainEffects,
    retry: options.dependencies?.retry ?? retryInboxUpdate,
    fail: options.dependencies?.fail ?? failInboxUpdate,
    review: options.dependencies?.review ?? moveInboxUpdateToReview,
  };

  // A worker can crash after claiming an update, bypassing the handler's
  // retry branch. The next lease claim increments attempt_count; once it is
  // above the configured limit, stop before invoking the handler again.
  if (claimed.attempt_count > maxAttempts) {
    const changed = await dependencies.fail(
      db, claimed.update_id, claimed.lease_token, "retry_limit_reached", { now },
    );
    return {
      status: "failed",
      errorCode: "retry_limit_reached",
      stateChanged: changed,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(claimed.payload_json);
  } catch {
    const changed = await dependencies.fail(
      db, claimed.update_id, claimed.lease_token, "invalid_update_json", { now },
    );
    return { status: "failed", errorCode: "invalid_update_json", stateChanged: changed };
  }

  const classification = classifyTelegramUpdate(parsed);
  if (classification.status === "malformed") {
    const changed = await dependencies.fail(
      db, claimed.update_id, claimed.lease_token, "malformed_update", { now },
    );
    return { status: "failed", errorCode: "malformed_update", stateChanged: changed };
  }

  if (String(classification.updateId) !== claimed.update_id) {
    const changed = await dependencies.fail(
      db, claimed.update_id, claimed.lease_token, "update_id_mismatch", { now },
    );
    return { status: "failed", errorCode: "update_id_mismatch", stateChanged: changed };
  }

  if (classification.status === "unsupported") {
    const changed = await dependencies.review(
      db, claimed.update_id, claimed.lease_token, "unsupported_update", { now },
    );
    return { status: "needs_review", errorCode: "unsupported_update", stateChanged: changed };
  }

  const handler = options.handlers?.[classification.kind];
  if (!handler) {
    const changed = await dependencies.review(
      db, claimed.update_id, claimed.lease_token, "handler_not_configured", { now },
    );
    return { status: "needs_review", errorCode: "handler_not_configured", stateChanged: changed };
  }

  let handlerResult: InboxHandlerResult;
  try {
    handlerResult = await handler(parsed as Record<string, unknown>, {
      updateId: claimed.update_id,
      receivedAt: claimed.received_at,
    });
    if (!handlerResult || !Array.isArray(handlerResult.domainEffects)) {
      throw new Error("invalid_handler_result");
    }
  } catch (error) {
    // Handlers only prepare D1 statements; they must not perform external
    // side effects. Therefore an unexpected handler exception (including a
    // transient D1 read failure) is safe to retry with bounded backoff.
    const explicitRetryable = error instanceof RetryableInboxProcessingError;
    if (claimed.attempt_count < maxAttempts) {
      const nextAttemptAt = calculateInboxRetryAt(
        now,
        claimed.attempt_count,
        options.baseRetryDelayMs,
        options.maxRetryDelayMs,
      );
      const changed = await dependencies.retry(
        db, claimed.update_id, claimed.lease_token,
        nextAttemptAt, "transient_handler_error", { now },
      );
      return changed
        ? { status: "retry_scheduled", nextAttemptAt }
        : { status: "lease_lost" };
    }

    const errorCode = explicitRetryable ? "retry_limit_reached" : "handler_failed";
    const changed = await dependencies.fail(
      db, claimed.update_id, claimed.lease_token, errorCode, { now },
    );
    return { status: "failed", errorCode, stateChanged: changed };
  }

  // Deliberately outside the handler catch: D1/guard failures must bubble up.
  // The lease then expires naturally and the row can be safely reclaimed.
  const commitStatus = await dependencies.commit(
    db,
    {
      updateId: claimed.update_id,
      leaseToken: claimed.lease_token,
      receivedAt: claimed.received_at,
    },
    handlerResult.domainEffects,
  );
  return { status: commitStatus };
}
