export interface InboxCommitInput {
  updateId: string;
  leaseToken: string;
  receivedAt: string;
  processedAt?: string;
}

export type InboxCommitResult = "committed" | "already_processed" | "lease_lost";

/**
 * Commits domain effects, the idempotency marker and inbox completion in one
 * D1 batch. The marker-insert trigger first proves that the supplied token owns
 * the current unexpired inbox lease. The completion trigger then fences the
 * same lease again using the database clock. Either guard aborts the whole
 * batch, including every preceding domain statement.
 *
 * The completion UPDATE intentionally targets the update_id without filtering
 * by lease token or status. Filtering those conditions in WHERE could produce
 * a successful zero-row UPDATE, which would not fire the database trigger and
 * could allow preceding statements in the batch to commit.
 */
export async function commitInboxDomainEffects(
  db: D1Database,
  input: InboxCommitInput,
  domainEffects: D1PreparedStatement[],
): Promise<InboxCommitResult> {
  const processedAt = input.processedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(processedAt))) {
    throw new Error("invalid_inbox_processed_timestamp");
  }
  if (!/^\\d+$/.test(input.updateId)) throw new Error("invalid_inbox_update_id");
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(input.leaseToken)) {
    throw new Error("invalid_inbox_lease_token");
  }
  if (!Number.isFinite(Date.parse(input.receivedAt))) {
    throw new Error("invalid_inbox_received_timestamp");
  }

  const marker = db.prepare(`
    INSERT INTO processed_telegram_updates (
      update_id, status, received_at, processed_at, error_code, lease_token
    ) VALUES (?, 'completed', ?, ?, NULL, ?)
  `).bind(input.updateId, input.receivedAt, processedAt, input.leaseToken);

  // The DB trigger must evaluate this UPDATE for every existing update_id.
  // Its OLD-row checks reject stale, expired or non-processing leases.
  const complete = db.prepare(`
    UPDATE telegram_update_inbox
    SET status = 'completed',
        processed_at = ?,
        lease_token = ?,
        next_attempt_at = NULL,
        error_code = NULL
    WHERE update_id = ?
  `).bind(processedAt, input.leaseToken, input.updateId);

  const clearLease = db.prepare(`
    UPDATE telegram_update_inbox
    SET lease_token = NULL, lease_expires_at = NULL
    WHERE update_id = ? AND status = 'completed' AND lease_token = ?
  `).bind(input.updateId, input.leaseToken);

  const clearMarkerLease = db.prepare(`
    UPDATE processed_telegram_updates
    SET lease_token = NULL
    WHERE update_id = ? AND lease_token = ?
  `).bind(input.updateId, input.leaseToken);

  try {
    await db.batch([...domainEffects, marker, complete, clearLease, clearMarkerLease]);
    return "committed";
  } catch {
    // A duplicate completed marker means another valid attempt committed first.
    // Retry only inbox bookkeeping; never replay domain effects.
    const existing = await db.prepare(`
      SELECT update_id
      FROM processed_telegram_updates
      WHERE update_id = ? AND status = 'completed'
      LIMIT 1
    `).bind(input.updateId).all<{ update_id: string }>();

    if (!existing.success) throw new Error("inbox_commit_storage_error");
    if (existing.results?.length) {
      try {
        await db.batch([complete, clearLease, clearMarkerLease]);
        return "already_processed";
      } catch {
        return "lease_lost";
      }
    }

    const current = await db.prepare(`
      SELECT update_id
      FROM telegram_update_inbox
      WHERE update_id = ?
        AND status = 'processing'
        AND lease_token = ?
        AND lease_expires_at IS NOT NULL
        AND julianday(lease_expires_at) > julianday('now')
      LIMIT 1
    `).bind(input.updateId, input.leaseToken)
      .all<{ update_id: string }>();

    if (!current.success) throw new Error("inbox_commit_storage_error");
    if (!current.results?.length) return "lease_lost";
    throw new Error("inbox_domain_commit_failed");
  }
}
