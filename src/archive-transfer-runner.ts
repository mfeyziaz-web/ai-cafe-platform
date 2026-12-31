export interface ClaimedArchiveTransfer {
  id: string;
  archive_destination: "project_archive" | "identity_archive";
  archive_kind: string;
  owner_user_id: string;
  identity_verification_id: string | null;
  source_chat_id: string;
  source_message_id: string;
  attempt_count: number;
  lease_token: string;
  lease_expires_at: string;
}

export interface ArchiveTransferClaimOptions {
  now?: string;
  leaseDurationMs?: number;
  leaseToken?: string;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const LEASE_MS_MIN = 10_000;
const LEASE_MS_MAX = 5 * 60_000;
export const ARCHIVE_TRANSFER_MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;

function normalizedNow(value?: string): string {
  const parsed = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_archive_transfer_timestamp");
  return new Date(parsed).toISOString();
}

function validateLease(id: string, token: string): void {
  if (!SAFE_ID.test(id) || !/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
    throw new Error("invalid_archive_transfer_lease_identity");
  }
}

function validMessageId(value: string): boolean {
  if (!/^\d{1,16}$/.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0;
}

async function changedOne(result: D1Result): Promise<boolean> {
  if (!result.success) throw new Error("archive_transfer_storage_error");
  return result.meta.changes === 1;
}

/** Atomically claim one due pending transfer. No Telegram request is made here. */
export async function claimNextArchiveTransfer(
  db: D1Database,
  options: ArchiveTransferClaimOptions = {},
): Promise<ClaimedArchiveTransfer | null> {
  const now = normalizedNow(options.now);
  const duration = options.leaseDurationMs ?? 60_000;
  if (!Number.isInteger(duration) || duration < LEASE_MS_MIN || duration > LEASE_MS_MAX) {
    throw new Error("invalid_archive_transfer_lease_duration");
  }
  const token = options.leaseToken ?? crypto.randomUUID();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
    throw new Error("invalid_archive_transfer_lease_token");
  }
  const expires = new Date(Date.parse(now) + duration).toISOString();
  const result = await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'sending', attempt_count = attempt_count + 1,
        lease_token = ?, lease_expires_at = ?, updated_at = ?, error_code = NULL
    WHERE id = (
      SELECT id FROM telegram_archive_transfer_jobs
      WHERE status = 'pending' AND next_attempt_at <= ?
      ORDER BY next_attempt_at, created_at, id
      LIMIT 1
    )
    AND status = 'pending' AND next_attempt_at <= ?
    RETURNING id, archive_destination, archive_kind, owner_user_id,
      identity_verification_id, source_chat_id, source_message_id,
      attempt_count, lease_token, lease_expires_at
  `).bind(token, expires, now, now, now).all<ClaimedArchiveTransfer>();
  if (!result.success) throw new Error("archive_transfer_storage_error");
  return result.results?.[0] ?? null;
}

/** Mark sent only after copyMessage returns a definitive destination message ID. */
export async function markArchiveTransferSent(
  db: D1Database,
  id: string,
  leaseToken: string,
  destinationMessageId: string,
  options: { now?: string } = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLease(id, leaseToken);
  if (!validMessageId(destinationMessageId)) {
    throw new Error("invalid_archive_transfer_destination_message");
  }
  return changedOne(await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'sent', destination_message_id = ?, completed_at = ?,
        lease_token = NULL, lease_expires_at = NULL, error_code = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)
  `).bind(destinationMessageId, now, now, id, leaseToken, now).run());
}

/**
 * A definitive retryable rejection (currently Telegram 429) is rescheduled
 * with bounded exponential backoff. Ambiguous outcomes must use unknown instead.
 */
export async function retryArchiveTransfer(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: { now?: string; maxAttempts?: number } = {},
): Promise<"rescheduled" | "failed" | "stale"> {
  const now = normalizedNow(options.now);
  validateLease(id, leaseToken);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(errorCode)) {
    throw new Error("invalid_archive_transfer_error_code");
  }
  const maxAttempts = options.maxAttempts ?? ARCHIVE_TRANSFER_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new Error("invalid_archive_transfer_max_attempts");
  }
  const row = await db.prepare(`
    SELECT attempt_count FROM telegram_archive_transfer_jobs
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)
  `).bind(id, leaseToken, now).first<{ attempt_count: number }>();
  if (!row) return "stale";

  if (row.attempt_count >= maxAttempts) {
    const changed = await changedOne(await db.prepare(`
      UPDATE telegram_archive_transfer_jobs
      SET status = 'failed', error_code = ?, lease_token = NULL,
          lease_expires_at = NULL, updated_at = ?
      WHERE id = ? AND status = 'sending' AND lease_token = ?
        AND julianday(lease_expires_at) > julianday(?)
    `).bind(errorCode, now, id, leaseToken, now).run());
    return changed ? "failed" : "stale";
  }

  const delay = Math.min(RETRY_BASE_MS * (2 ** Math.max(0, row.attempt_count - 1)), RETRY_MAX_MS);
  const nextAttemptAt = new Date(Date.parse(now) + delay).toISOString();
  const changed = await changedOne(await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'pending', next_attempt_at = ?, error_code = ?,
        lease_token = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND julianday(lease_expires_at) > julianday(?)
  `).bind(nextAttemptAt, errorCode, now, id, leaseToken, now).run());
  return changed ? "rescheduled" : "stale";
}

/** A definitive permanent Telegram rejection is terminal. */
export async function failArchiveTransfer(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: { now?: string } = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLease(id, leaseToken);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(errorCode)) {
    throw new Error("invalid_archive_transfer_error_code");
  }
  return changedOne(await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'failed', error_code = ?, lease_token = NULL,
        lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)
  `).bind(errorCode, now, id, leaseToken, now).run());
}

/** Ambiguous remote outcomes must never be retried automatically. */
export async function markArchiveTransferUnknown(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: { now?: string } = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLease(id, leaseToken);
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(errorCode)) {
    throw new Error("invalid_archive_transfer_error_code");
  }
  return changedOne(await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'unknown', error_code = ?, lease_token = NULL,
        lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL AND julianday(lease_expires_at) > julianday(?)
  `).bind(errorCode, now, id, leaseToken, now).run());
}

/** Expired leases become unknown, never pending, to prevent duplicate archive copies. */
export async function recoverExpiredArchiveTransfers(
  db: D1Database,
  options: { now?: string; maxBatchSize?: number } = {},
): Promise<number> {
  const now = normalizedNow(options.now);
  const limit = options.maxBatchSize ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("invalid_archive_transfer_recovery_batch_size");
  }
  const result = await db.prepare(`
    UPDATE telegram_archive_transfer_jobs
    SET status = 'unknown', error_code = 'delivery_lease_expired',
        lease_token = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id IN (
      SELECT id FROM telegram_archive_transfer_jobs
      WHERE status = 'sending' AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) <= julianday(?)
      ORDER BY julianday(lease_expires_at), created_at
      LIMIT ?
    )
    AND status = 'sending' AND lease_expires_at IS NOT NULL
    AND julianday(lease_expires_at) <= julianday(?)
  `).bind(now, now, limit, now).run();
  if (!result.success) throw new Error("archive_transfer_storage_error");
  return result.meta.changes;
}
