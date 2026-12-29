import type { ArchiveFileKind, ArchiveDestination } from "./file-archive-policy";

export interface EnqueueArchiveTransferInput {
  id: string;
  idempotencyKey: string;
  kind: ArchiveFileKind;
  ownerUserId: string;
  sourceChatId: string;
  sourceMessageId: string;
  identityVerificationId?: string | null;
  now?: string;
}

export interface EnqueuedArchiveTransfer {
  id: string;
  destination: ArchiveDestination;
  status: "pending" | "existing";
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const TELEGRAM_ID = /^-?\d{1,32}$/;
const MESSAGE_ID = /^\d{1,32}$/;
const PROJECT_KINDS = new Set<ArchiveFileKind>([
  "project_attachment", "conversation_attachment", "portfolio_sample",
  "project_deliverable", "reference_file",
]);

/**
 * Persist only the minimum metadata needed for a later Telegram copyMessage call.
 * This function never calls Telegram and never stores file names or file contents.
 */
export async function enqueueArchiveTransfer(
  db: D1Database,
  input: EnqueueArchiveTransferInput,
): Promise<EnqueuedArchiveTransfer> {
  if (!SAFE_ID.test(input.id) || !SAFE_ID.test(input.idempotencyKey) ||
      !SAFE_ID.test(input.ownerUserId)) {
    throw new Error("invalid_archive_transfer_reference");
  }
  if (!TELEGRAM_ID.test(input.sourceChatId) || !MESSAGE_ID.test(input.sourceMessageId) ||
      !Number.isSafeInteger(Number(input.sourceMessageId)) || Number(input.sourceMessageId) < 1) {
    throw new Error("invalid_archive_transfer_source");
  }

  const destination: ArchiveDestination =
    input.kind === "identity_document" ? "identity_archive" : "project_archive";
  const verificationId = input.identityVerificationId ?? null;
  if (input.kind === "identity_document") {
    if (!verificationId || !SAFE_ID.test(verificationId)) {
      throw new Error("identity_archive_verification_required");
    }
  } else if (!PROJECT_KINDS.has(input.kind) || verificationId !== null) {
    throw new Error("invalid_project_archive_kind");
  }

  const parsedNow = Date.parse(input.now ?? new Date().toISOString());
  if (!Number.isFinite(parsedNow)) throw new Error("invalid_archive_transfer_timestamp");
  const now = new Date(parsedNow).toISOString();

  const result = await db.prepare(`
    INSERT INTO telegram_archive_transfer_jobs (
      id, idempotency_key, archive_destination, archive_kind, owner_user_id,
      identity_verification_id, source_chat_id, source_message_id, status,
      created_at, updated_at
    )
    SELECT ?, ?, ?, ?, u.id, ?, ?, ?, 'pending', ?, ?
    FROM users u
    WHERE u.id = ? AND u.status = 'active'
    ON CONFLICT(idempotency_key) DO NOTHING
  `).bind(
    input.id, input.idempotencyKey, destination, input.kind, verificationId,
    input.sourceChatId, input.sourceMessageId, now, now, input.ownerUserId,
  ).run();

  if (!result.success) throw new Error("archive_transfer_enqueue_failed");
  if (result.meta.changes === 1) {
    return { id: input.id, destination, status: "pending" };
  }

  const existing = await db.prepare(`
    SELECT id, archive_destination, archive_kind, owner_user_id,
      identity_verification_id, source_chat_id, source_message_id
    FROM telegram_archive_transfer_jobs
    WHERE idempotency_key = ?
  `).bind(input.idempotencyKey).first<{
    id: string; archive_destination: ArchiveDestination; archive_kind: ArchiveFileKind;
    owner_user_id: string; identity_verification_id: string | null;
    source_chat_id: string; source_message_id: string;
  }>();

  if (!existing || existing.archive_destination !== destination ||
      existing.archive_kind !== input.kind || existing.owner_user_id !== input.ownerUserId ||
      existing.identity_verification_id !== verificationId ||
      existing.source_chat_id !== input.sourceChatId ||
      existing.source_message_id !== input.sourceMessageId) {
    throw new Error("archive_transfer_idempotency_conflict");
  }
  return { id: existing.id, destination, status: "existing" };
}
