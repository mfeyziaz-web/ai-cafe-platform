export interface NewOutboxMessage {
  id: string;
  idempotencyKey: string;
  recipientUserId: string;
  templateKey: string;
  payloadRef: string;
  createdAt?: string;
}

export interface ClaimedOutboxMessage {
  id: string;
  idempotency_key: string;
  recipient_user_id: string;
  template_key: string;
  payload_ref: string;
  attempt_count: number;
  lease_token: string;
  lease_expires_at: string;
}

export interface OutboxClaimOptions {
  now?: string;
  leaseDurationMs?: number;
  leaseToken?: string;
}

export interface OutboxMutationOptions {
  now?: string;
}

const DEFAULT_LEASE_DURATION_MS = 60_000;
const MIN_LEASE_DURATION_MS = 10_000;
const MAX_LEASE_DURATION_MS = 5 * 60_000;
const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_TEMPLATE = /^[a-z][a-z0-9_.-]{0,79}$/;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

function normalizedNow(value?: string): string {
  const parsed = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_outbox_timestamp");
  return new Date(parsed).toISOString();
}

function validateNewMessage(message: NewOutboxMessage): void {
  if (!SAFE_ID.test(message.id)) throw new Error("invalid_outbox_id");
  if (!SAFE_ID.test(message.idempotencyKey)) throw new Error("invalid_outbox_idempotency_key");
  if (!SAFE_ID.test(message.recipientUserId)) throw new Error("invalid_outbox_recipient_ref");
  if (!SAFE_TEMPLATE.test(message.templateKey)) throw new Error("invalid_outbox_template_key");
  if (!SAFE_ID.test(message.payloadRef)) throw new Error("invalid_outbox_payload_ref");
}

/**
 * Returns a prepared statement for inclusion in the caller's D1 batch.
 * It intentionally does not execute a write by itself. The caller must put
 * domain writes, processed-update marker, this statement, and inbox completion
 * in one atomic db.batch([...]) after applying the same lease/idempotency guard.
 * Only internal references are accepted; never pass message text or chat IDs.
 */
export function prepareOutboxMessage(
  db: D1Database,
  message: NewOutboxMessage,
): D1PreparedStatement {
  validateNewMessage(message);
  const now = normalizedNow(message.createdAt);
  return db.prepare(`
    INSERT INTO telegram_outbox (
      id, idempotency_key, kind, recipient_user_id, template_key,
      payload_ref, status, attempt_count, created_at, updated_at
    )
    VALUES (?, ?, 'telegram_message', ?, ?, ?, 'pending', 0, ?, ?)
  `).bind(
    message.id,
    message.idempotencyKey,
    message.recipientUserId,
    message.templateKey,
    message.payloadRef,
    now,
    now,
  );
}

function changedOne(result: D1Result): boolean {
  if (!result.success) throw new Error("outbox_storage_error");
  return result.meta.changes === 1;
}

/** Atomically leases one due message; no recipient address or message body is returned. */
export async function claimNextOutboxMessage(
  db: D1Database,
  options: OutboxClaimOptions = {},
): Promise<ClaimedOutboxMessage | null> {
  const now = normalizedNow(options.now);
  const duration = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (!Number.isInteger(duration) || duration < MIN_LEASE_DURATION_MS || duration > MAX_LEASE_DURATION_MS) {
    throw new Error("invalid_outbox_lease_duration");
  }
  const token = options.leaseToken ?? crypto.randomUUID();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(token)) throw new Error("invalid_outbox_lease_token");
  const expires = new Date(Date.parse(now) + duration).toISOString();

  const result = await db.prepare(`
    UPDATE telegram_outbox
    SET status = 'sending',
        attempt_count = attempt_count + 1,
        lease_token = ?,
        lease_expires_at = ?,
        updated_at = ?,
        error_code = NULL
    WHERE id = (
      SELECT id FROM telegram_outbox
      WHERE status = 'pending'
        AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
      ORDER BY julianday(COALESCE(next_attempt_at, created_at)), created_at
      LIMIT 1
    )
    AND status = 'pending'
    AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
    RETURNING id, idempotency_key, recipient_user_id, template_key,
      payload_ref, attempt_count, lease_token, lease_expires_at
  `).bind(token, expires, now, now, now).all<ClaimedOutboxMessage>();

  if (!result.success) throw new Error("outbox_storage_error");
  return result.results?.[0] ?? null;
}

async function mutateLease(
  db: D1Database,
  sql: string,
  values: unknown[],
): Promise<boolean> {
  const result = await db.prepare(sql).bind(...values).run();
  return changedOne(result);
}

/** Mark an expired in-flight send as ambiguous; it must never be auto-sent again. */
export async function markExpiredOutboxMessageUnknown(
  db: D1Database,
  id: string,
  options: OutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  if (!SAFE_ID.test(id)) throw new Error("invalid_outbox_id");
  return mutateLease(db, `
    UPDATE telegram_outbox
    SET status = 'unknown', error_code = 'delivery_lease_expired',
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending'
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) <= julianday(?)
  `, [now, id, now]);
}

/**
 * Move a bounded batch of expired in-flight sends to an ambiguous terminal state.
 * Expired sends are never returned to pending: Telegram may already have accepted them.
 */
export async function recoverExpiredOutboxBatch(
  db: D1Database,
  options: OutboxMutationOptions & { maxBatchSize?: number } = {},
): Promise<number> {
  const now = normalizedNow(options.now);
  const maxBatchSize = options.maxBatchSize ?? 10;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
    throw new Error("invalid_outbox_recovery_batch_size");
  }

  const result = await db.prepare(`
    UPDATE telegram_outbox
    SET status = 'unknown', error_code = 'delivery_lease_expired',
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, updated_at = ?
    WHERE id IN (
      SELECT id FROM telegram_outbox
      WHERE status = 'sending'
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) <= julianday(?)
      ORDER BY julianday(lease_expires_at), created_at
      LIMIT ?
    )
    AND status = 'sending'
    AND lease_expires_at IS NOT NULL
    AND julianday(lease_expires_at) <= julianday(?)
  `).bind(now, now, maxBatchSize, now).run();

  if (!result.success) throw new Error("outbox_storage_error");
  return result.meta.changes;
}

/** Mark delivered only after a definitive successful Telegram API response. */
export async function markOutboxSent(
  db: D1Database,
  id: string,
  leaseToken: string,
  telegramMessageId: string,
  options: OutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  if (!SAFE_ID.test(id) || !SAFE_ID.test(leaseToken) || !/^\d{1,32}$/.test(telegramMessageId)) {
    throw new Error("invalid_outbox_delivery_receipt");
  }
  return mutateLease(db, `
    UPDATE telegram_outbox
    SET status = 'sent', sent_at = ?, telegram_message_id = ?,
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, error_code = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [now, telegramMessageId, now, id, leaseToken, now]);
}

/** Retry only a known transient failure; ambiguous network outcomes must be unknown, not retried. */
export async function retryOutboxMessage(
  db: D1Database,
  id: string,
  leaseToken: string,
  nextAttemptAt: string,
  errorCode: string,
  options: OutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  const retryAt = normalizedNow(nextAttemptAt);
  if (Date.parse(retryAt) <= Date.parse(now)) throw new Error("outbox_retry_must_be_in_future");
  if (!SAFE_ID.test(id) || !SAFE_ID.test(leaseToken) || !SAFE_ERROR_CODE.test(errorCode)) {
    throw new Error("invalid_outbox_retry");
  }
  return mutateLease(db, `
    UPDATE telegram_outbox
    SET status = 'pending', next_attempt_at = ?, error_code = ?,
        lease_token = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [retryAt, errorCode, now, id, leaseToken, now]);
}

/** Record an ambiguous send result; never auto-retry this state because duplicates are possible. */
export async function markOutboxUnknown(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: OutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  if (!SAFE_ID.test(id) || !SAFE_ID.test(leaseToken) || !SAFE_ERROR_CODE.test(errorCode)) {
    throw new Error("invalid_outbox_unknown_result");
  }
  return mutateLease(db, `
    UPDATE telegram_outbox
    SET status = 'unknown', error_code = ?,
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [errorCode, now, id, leaseToken, now]);
}

/** Mark a definitive permanent failure; recovery requires a separate audited action. */
export async function failOutboxMessage(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: OutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  if (!SAFE_ID.test(id) || !SAFE_ID.test(leaseToken) || !SAFE_ERROR_CODE.test(errorCode)) {
    throw new Error("invalid_outbox_failure");
  }
  return mutateLease(db, `
    UPDATE telegram_outbox
    SET status = 'failed', error_code = ?,
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [errorCode, now, id, leaseToken, now]);
}
