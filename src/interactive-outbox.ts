export type InteractiveOutboxOperationType = "edit_message" | "answer_callback_query" | "send_message";

export interface NewInteractiveOutboxOperation {
  id: string;
  idempotencyKey: string;
  operationType: InteractiveOutboxOperationType;
  templateKey: string;
  payloadRef: string;
  recipientUserId?: string;
  telegramMessageId?: string;
  callbackQueryId?: string;
  createdAt?: string;
}

export interface ClaimedInteractiveOutboxOperation {
  id: string;
  idempotency_key: string;
  operation_type: InteractiveOutboxOperationType;
  recipient_user_id: string | null;
  template_key: string;
  payload_ref: string;
  telegram_message_id: string | null;
  callback_query_id: string | null;
  attempt_count: number;
  lease_token: string;
  lease_expires_at: string;
}

export interface InteractiveOutboxClaimOptions {
  now?: string;
  leaseDurationMs?: number;
  leaseToken?: string;
}

export interface InteractiveOutboxMutationOptions {
  now?: string;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_TEMPLATE = /^[a-z][a-z0-9_.-]{0,79}$/;
const SAFE_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_LEASE_DURATION_MS = 60_000;
const MIN_LEASE_DURATION_MS = 10_000;
const MAX_LEASE_DURATION_MS = 5 * 60_000;

function normalizedNow(value?: string): string {
  const parsed = value === undefined ? Date.now() : Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_interactive_outbox_timestamp");
  return new Date(parsed).toISOString();
}

function validateOperation(operation: NewInteractiveOutboxOperation): void {
  if (!SAFE_ID.test(operation.id)) throw new Error("invalid_interactive_outbox_id");
  if (!SAFE_ID.test(operation.idempotencyKey)) {
    throw new Error("invalid_interactive_outbox_idempotency_key");
  }
  if (!SAFE_TEMPLATE.test(operation.templateKey)) {
    throw new Error("invalid_interactive_outbox_template_key");
  }
  if (!SAFE_ID.test(operation.payloadRef)) {
    throw new Error("invalid_interactive_outbox_payload_ref");
  }

  if (operation.operationType === "edit_message") {
    if (!operation.recipientUserId || !SAFE_ID.test(operation.recipientUserId) ||
        !operation.telegramMessageId || !/^\d{1,32}$/.test(operation.telegramMessageId) ||
        operation.callbackQueryId !== undefined) {
      throw new Error("invalid_interactive_edit_target");
    }
    return;
  }

  if (operation.operationType === "answer_callback_query") {
    if (operation.recipientUserId !== undefined || operation.telegramMessageId !== undefined ||
        !operation.callbackQueryId || !/^[\\x21-\\x7E]{1,256}$/.test(operation.callbackQueryId)) {
      throw new Error("invalid_interactive_callback_target");
    }
    return;
  }

  if (operation.operationType === "send_message") {
    if (!operation.recipientUserId || !SAFE_ID.test(operation.recipientUserId) ||
        operation.telegramMessageId !== undefined || operation.callbackQueryId !== undefined ||
        operation.templateKey !== "admin_unknown_outbox_list.v1") {
      throw new Error("invalid_interactive_send_target");
    }
    return;
  }

  throw new Error("unsupported_interactive_outbox_operation");
}

/**
 * Builds an insert for inclusion in the same D1 batch as the Inbox/domain commit.
 * It never writes independently and accepts only internal payload references.
 */
export function prepareInteractiveOutboxOperation(
  db: D1Database,
  operation: NewInteractiveOutboxOperation,
): D1PreparedStatement {
  validateOperation(operation);
  const now = normalizedNow(operation.createdAt);
  return db.prepare(`
    INSERT INTO telegram_outbox_operations (
      id, idempotency_key, operation_type, recipient_user_id, template_key,
      payload_ref, telegram_message_id, callback_query_id, status,
      attempt_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
  `).bind(
    operation.id,
    operation.idempotencyKey,
    operation.operationType,
    operation.recipientUserId ?? null,
    operation.templateKey,
    operation.payloadRef,
    operation.telegramMessageId ?? null,
    operation.callbackQueryId ?? null,
    now,
    now,
  );
}

function changedOne(result: D1Result): boolean {
  if (!result.success) throw new Error("interactive_outbox_storage_error");
  return result.meta.changes === 1;
}

async function mutateLease(db: D1Database, sql: string, values: unknown[]): Promise<boolean> {
  return changedOne(await db.prepare(sql).bind(...values).run());
}

/** Atomically leases one due interactive operation. */
export async function claimNextInteractiveOutboxOperation(
  db: D1Database,
  options: InteractiveOutboxClaimOptions = {},
): Promise<ClaimedInteractiveOutboxOperation | null> {
  const now = normalizedNow(options.now);
  const duration = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  if (!Number.isInteger(duration) || duration < MIN_LEASE_DURATION_MS ||
      duration > MAX_LEASE_DURATION_MS) {
    throw new Error("invalid_interactive_outbox_lease_duration");
  }
  const token = options.leaseToken ?? crypto.randomUUID();
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(token)) {
    throw new Error("invalid_interactive_outbox_lease_token");
  }
  const expires = new Date(Date.parse(now) + duration).toISOString();

  const result = await db.prepare(`
    UPDATE telegram_outbox_operations
    SET status = 'sending',
        attempt_count = attempt_count + 1,
        lease_token = ?,
        lease_expires_at = ?,
        updated_at = ?,
        error_code = NULL
    WHERE id = (
      SELECT candidate.id FROM telegram_outbox_operations candidate
      WHERE candidate.status = 'pending'
        AND (candidate.next_attempt_at IS NULL OR julianday(candidate.next_attempt_at) <= julianday(?))
        AND (
          candidate.operation_type <> 'edit_message'
          OR NOT EXISTS (
            SELECT 1 FROM telegram_outbox_operations earlier
            WHERE earlier.operation_type = 'edit_message'
              AND earlier.recipient_user_id = candidate.recipient_user_id
              AND earlier.telegram_message_id = candidate.telegram_message_id
              AND earlier.status IN ('pending', 'sending', 'unknown')
              AND (
                julianday(earlier.created_at) < julianday(candidate.created_at)
                OR (earlier.created_at = candidate.created_at AND earlier.rowid < candidate.rowid)
              )
          )
        )
      ORDER BY
        CASE candidate.operation_type WHEN 'answer_callback_query' THEN 0 ELSE 1 END,
        julianday(COALESCE(candidate.next_attempt_at, candidate.created_at)), candidate.created_at, candidate.id
      LIMIT 1
    )
    AND status = 'pending'
    AND (next_attempt_at IS NULL OR julianday(next_attempt_at) <= julianday(?))
    RETURNING id, idempotency_key, operation_type, recipient_user_id,
      template_key, payload_ref, telegram_message_id, callback_query_id,
      attempt_count, lease_token, lease_expires_at
  `).bind(token, expires, now, now, now).all<ClaimedInteractiveOutboxOperation>();

  if (!result.success) throw new Error("interactive_outbox_storage_error");
  return result.results?.[0] ?? null;
}

function validateLeaseIdentity(id: string, leaseToken: string): void {
  if (!SAFE_ID.test(id) || !/^[a-zA-Z0-9_-]{16,128}$/.test(leaseToken)) {
    throw new Error("invalid_interactive_outbox_lease_identity");
  }
}

/** Mark complete only after a definitive successful API response. */
export async function markInteractiveOutboxSent(
  db: D1Database,
  id: string,
  leaseToken: string,
  options: InteractiveOutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLeaseIdentity(id, leaseToken);
  return mutateLease(db, `
    UPDATE telegram_outbox_operations
    SET status = 'sent', sent_at = ?, lease_token = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL,
        error_code = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [now, now, id, leaseToken, now]);
}

/** Retry only a known transient failure; ambiguous results must use unknown. */
export async function retryInteractiveOutboxOperation(
  db: D1Database,
  id: string,
  leaseToken: string,
  nextAttemptAt: string,
  errorCode: string,
  options: InteractiveOutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  const retryAt = normalizedNow(nextAttemptAt);
  validateLeaseIdentity(id, leaseToken);
  if (Date.parse(retryAt) <= Date.parse(now) || !SAFE_ERROR_CODE.test(errorCode)) {
    throw new Error("invalid_interactive_outbox_retry");
  }
  return mutateLease(db, `
    UPDATE telegram_outbox_operations
    SET status = 'pending', next_attempt_at = ?, error_code = ?,
        lease_token = NULL, lease_expires_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [retryAt, errorCode, now, id, leaseToken, now]);
}

/** Terminal failure after a definitive permanent API rejection. */
export async function failInteractiveOutboxOperation(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: InteractiveOutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLeaseIdentity(id, leaseToken);
  if (!SAFE_ERROR_CODE.test(errorCode)) throw new Error("invalid_interactive_outbox_error_code");
  return mutateLease(db, `
    UPDATE telegram_outbox_operations
    SET status = 'failed', error_code = ?, lease_token = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [errorCode, now, id, leaseToken, now]);
}

/** Ambiguous API outcomes are terminal and are never automatically retried. */
export async function markInteractiveOutboxUnknown(
  db: D1Database,
  id: string,
  leaseToken: string,
  errorCode: string,
  options: InteractiveOutboxMutationOptions = {},
): Promise<boolean> {
  const now = normalizedNow(options.now);
  validateLeaseIdentity(id, leaseToken);
  if (!SAFE_ERROR_CODE.test(errorCode)) throw new Error("invalid_interactive_outbox_error_code");
  return mutateLease(db, `
    UPDATE telegram_outbox_operations
    SET status = 'unknown', error_code = ?, lease_token = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL, updated_at = ?
    WHERE id = ? AND status = 'sending' AND lease_token = ?
      AND lease_expires_at IS NOT NULL
      AND julianday(lease_expires_at) > julianday(?)
  `, [errorCode, now, id, leaseToken, now]);
}

/** Expired operations become unknown, never pending, because the remote result is ambiguous. */
export async function recoverExpiredInteractiveOutboxBatch(
  db: D1Database,
  options: InteractiveOutboxMutationOptions & { maxBatchSize?: number } = {},
): Promise<number> {
  const now = normalizedNow(options.now);
  const maxBatchSize = options.maxBatchSize ?? 10;
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 100) {
    throw new Error("invalid_interactive_outbox_recovery_batch_size");
  }
  const result = await db.prepare(`
    UPDATE telegram_outbox_operations
    SET status = 'unknown', error_code = 'delivery_lease_expired',
        lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = NULL, updated_at = ?
    WHERE id IN (
      SELECT id FROM telegram_outbox_operations
      WHERE status = 'sending' AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) <= julianday(?)
      ORDER BY julianday(lease_expires_at), created_at
      LIMIT ?
    )
    AND status = 'sending' AND lease_expires_at IS NOT NULL
    AND julianday(lease_expires_at) <= julianday(?)
  `).bind(now, now, maxBatchSize, now).run();

  if (!result.success) throw new Error("interactive_outbox_storage_error");
  return result.meta.changes;
}
