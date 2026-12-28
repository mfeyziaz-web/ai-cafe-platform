import {
  claimNextInboxUpdate,
  type ClaimedInboxUpdate,
} from "./inbox-lease";
import {
  processClaimedInboxUpdate,
  type ProcessInboxOptions,
  type ProcessInboxResult,
} from "./inbox-processor";

export interface InboxBatchRunnerOptions extends ProcessInboxOptions {
  /** Maximum number of updates claimed in one invocation. */
  maxBatchSize?: number;
  /** Test seams; production defaults use the real D1 lease and processor. */
  claim?: (db: D1Database) => Promise<ClaimedInboxUpdate | null>;
  process?: (
    db: D1Database,
    claimed: ClaimedInboxUpdate,
    options: ProcessInboxOptions,
  ) => Promise<ProcessInboxResult>;
}

export interface InboxBatchRunnerResult {
  claimed: number;
  results: ProcessInboxResult[];
}

/**
 * Processes a bounded batch sequentially. It does not schedule itself, create
 * handlers, or perform Telegram network calls. Unexpected storage/commit
 * failures bubble to the caller; any outstanding lease can expire and recover.
 */
export async function processInboxBatch(
  db: D1Database,
  options: InboxBatchRunnerOptions = {},
): Promise<InboxBatchRunnerResult> {
  const maxBatchSize = options.maxBatchSize ?? 10;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 50) {
    throw new Error("invalid_inbox_batch_size");
  }

  const claim = options.claim ?? ((database: D1Database) =>
    claimNextInboxUpdate(database, options.now === undefined ? {} : { now: options.now }));
  const process = options.process ?? processClaimedInboxUpdate;
  const processOptions: ProcessInboxOptions = {
    now: options.now,
    maxAttempts: options.maxAttempts,
    baseRetryDelayMs: options.baseRetryDelayMs,
    maxRetryDelayMs: options.maxRetryDelayMs,
    handlers: options.handlers,
    dependencies: options.dependencies,
  };

  const results: ProcessInboxResult[] = [];
  for (let index = 0; index < maxBatchSize; index += 1) {
    const claimed = await claim(db);
    if (!claimed) break;
    results.push(await process(db, claimed, processOptions));
  }

  return { claimed: results.length, results };
}
