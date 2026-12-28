export interface ClaimedInboxUpdate {
  update_id: string;
  payload_json: string;
  attempt_count: number;
  received_at: string;
  lease_token: string;
  lease_expires_at: string;
}

export interface ClaimOptions {
  now?: string;
  leaseDurationMs?: number;
  leaseToken?: string;
}

export interface LeaseMutationOptions {
  now?: string;
}

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MIN_LEASE_DURATION_MS = 10_000;
const MAX_LEASE_DURATION_MS = 5 * 60_000;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

function normalizedNow(value?: string): string {
  const parsed = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_lease_timestamp");
  return new Date(parsed).toISOString();
}

function validateErrorCode(errorCode: string): void {
  if (!SAFE_ERROR_CODE.test(errorCode)) {
    throw new Error("invalid_inbox_error_code");
  }
}

function changesOne(result: D1Result): boolean {
  if (!result.success) throw new Error("inbox_lease_storage_error");
  return result.meta.changes === 1;
}

/**
 * Atomically claims one due inbox row. The UPDATE's WHERE clause repeats the
 * eligibility condition, so competing consumers cannot both claim one row.
 */
export async function claimNextInboxUpdate(
  db: D1Database,
  options: ClaimOptions = {},
): Promise<ClaimedInboxUpdate | null> {
  const now = normalizedNow(options.now);
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (
    !Number.isInteger(leaseDurationMs) ||
    leaseDurationMs < MIN_LEASE_DURATION_MS ||
    leaseDurationMs > MAX_LEASE_DURATION_MS
  ) {
    throw new Error("invalid_inbox_lease_duration");
  }

  const leaseToken = options.leaseToken ?? crypto.randomUUID();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(leaseToken)) {
    throw new Error("invalid_inbox_lease_token");
  }

  const leaseExpiresAt = new Date(Date.parse(now) + leaseDurationMs).toISOString();
  const result = await db
    .prepare(`
      UPDATE telegram_update_inbox
      SET status = 'processing',
          attempt_count = attempt_count + 1,
          lease_token = ?,
          lease_expires_at = ?,
          last_attempt_at = ?,
          error_code = NULL
      WHERE update_id = (
        SELECT update_id
        FROM telegram_update_inbox
        WHERE payload_json <> ''
          AND (
            (status = 'received'
              AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?)))
            OR
            (status = 'processing'
              AND (lease_expires_at IS NULL OR julianday(lease_expires_at) <= julianday(?)))
          )
        ORDER BY julianday(COALESCE(next_attempt_at, received_at)), received_at
        LIMIT 1
      )
        AND payload_json <> ''
        AND (
          (status = 'received'
            AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?)))
          OR
          (status = 'processing'
            AND (lease_expires_at IS NULL OR julianday(lease_expires_at) <= julianday(?)))
        )
      RETURNING update_id, payload_json, attempt_count, received_at,
                lease_token, lease_expires_at
    `)
    .bind(leaseToken, leaseExpiresAt, now, now, now, now, now)
    .all<ClaimedInboxUpdate>();

  if (!result.success) throw new Error("inbox_lease_storage_error");
  return result.results?.[0] ?? null;
}

/**
 * Completes only the current, unexpired lease. A stale consumer is fenced out.
 */
export async function completeInboxUpdate(
  db: D1Database,
  updateId: string,
  leaseToken: string,
  options: LeaseMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  const result = await db
    .prepare(`
      UPDATE telegram_update_inbox
      SET status = 'completed',
          processed_at = ?,
          lease_token = NULL,
          lease_expires_at = NULL,
          next_attempt_at = NULL,
          error_code = NULL
      WHERE update_id = ?
        AND status = 'processing'
        AND lease_token = ?
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) > julianday(?)
    `)
    .bind(now, updateId, leaseToken, now)
    .run();

  return changesOne(result);
}

/**
 * Returns a transiently failed update to the received queue with a future
 * retry time. Only the current, unexpired lease holder may do this.
 */
export async function retryInboxUpdate(
  db: D1Database,
  updateId: string,
  leaseToken: string,
  nextAttemptAt: string,
  errorCode: string,
  options: LeaseMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  const retryAt = normalizedNow(nextAttemptAt);
  if (Date.parse(retryAt) <= Date.parse(now)) {
    throw new Error("inbox_retry_must_be_in_future");
  }
  validateErrorCode(errorCode);

  const result = await db
    .prepare(`
      UPDATE telegram_update_inbox
      SET status = 'received',
          lease_token = NULL,
          lease_expires_at = NULL,
          next_attempt_at = ?,
          error_code = ?
      WHERE update_id = ?
        AND status = 'processing'
        AND lease_token = ?
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) > julianday(?)
    `)
    .bind(retryAt, errorCode, updateId, leaseToken, now)
    .run();

  return changesOne(result);
}

/**
 * Marks a permanently failed update. Error codes are constrained to
 * non-sensitive machine-readable identifiers.
 */
export async function failInboxUpdate(
  db: D1Database,
  updateId: string,
  leaseToken: string,
  errorCode: string,
  options: LeaseMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateErrorCode(errorCode);

  const result = await db
    .prepare(`
      UPDATE telegram_update_inbox
      SET status = 'failed',
          processed_at = ?,
          lease_token = NULL,
          lease_expires_at = NULL,
          next_attempt_at = NULL,
          error_code = ?
      WHERE update_id = ?
        AND status = 'processing'
        AND lease_token = ?
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) > julianday(?)
    `)
    .bind(now, errorCode, updateId, leaseToken, now)
    .run();

  return changesOne(result);
}


/**
 * Moves an update to the manager-review queue. Only the current, unexpired
 * lease holder may perform this transition; the lease is cleared atomically.
 * The ordinary claim query intentionally does not select needs_review rows.
 */
export async function moveInboxUpdateToReview(
  db: D1Database,
  updateId: string,
  leaseToken: string,
  errorCode: string,
  options: LeaseMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateErrorCode(errorCode);

  const result = await db
    .prepare(`
      UPDATE telegram_update_inbox
      SET status = 'needs_review',
          processed_at = NULL,
          lease_token = NULL,
          lease_expires_at = NULL,
          next_attempt_at = NULL,
          error_code = ?
      WHERE update_id = ?
        AND status = 'processing'
        AND lease_token = ?
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) > julianday(?)
    `)
    .bind(errorCode, updateId, leaseToken, now)
    .run();

  return changesOne(result);
}
