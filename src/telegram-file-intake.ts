import type { ArchiveFileKind } from "./file-archive-policy";

export type FileIntakeKind = Exclude<ArchiveFileKind, "portfolio_sample">;

export interface CreateTelegramFileIntakeInput {
  id: string;
  idempotencyKey: string;
  ownerUserId: string;
  kind: FileIntakeKind;
  projectId?: string | null;
  conversationId?: string | null;
  identityVerificationId?: string | null;
  now?: string;
  expiresAt?: string;
}

export type CreateTelegramFileIntakeResult =
  | { status: "created"; id: string; expiresAt: string }
  | { status: "existing"; id: string; expiresAt: string };

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_INTAKE_LIFETIME_MS = 30 * 60_000;

function normalizeTimestamp(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("invalid_file_intake_timestamp");
  return new Date(parsed).toISOString();
}

/**
 * Opens exactly one short-lived, explicitly typed upload slot for a user.
 * D1 constraints/triggers enforce context ownership and prevent cross-archive
 * references. This function never calls Telegram or copies a file.
 */
export async function createTelegramFileIntake(
  db: D1Database,
  input: CreateTelegramFileIntakeInput,
): Promise<CreateTelegramFileIntakeResult> {
  if (!SAFE_ID.test(input.id) || !SAFE_ID.test(input.idempotencyKey) ||
      !SAFE_ID.test(input.ownerUserId)) {
    throw new Error("invalid_file_intake_reference");
  }

  const now = normalizeTimestamp(input.now ?? new Date().toISOString());
  const expiresAt = normalizeTimestamp(
    input.expiresAt ?? new Date(Date.parse(now) + MAX_INTAKE_LIFETIME_MS).toISOString(),
  );
  const lifetime = Date.parse(expiresAt) - Date.parse(now);
  if (lifetime <= 0 || lifetime > MAX_INTAKE_LIFETIME_MS) {
    throw new Error("invalid_file_intake_expiry");
  }

  const projectId = input.projectId ?? null;
  const conversationId = input.conversationId ?? null;
  const verificationId = input.identityVerificationId ?? null;
  if (input.kind === "identity_document") {
    if (!verificationId || projectId || conversationId) {
      throw new Error("invalid_identity_file_intake_context");
    }
  } else if (input.kind === "conversation_attachment") {
    if (!conversationId || projectId || verificationId) {
      throw new Error("invalid_conversation_file_intake_context");
    }
  } else if (!projectId || conversationId || verificationId) {
    throw new Error("invalid_project_file_intake_context");
  }

  const insert = await db.prepare(`
    INSERT INTO telegram_file_intake_sessions (
      id, idempotency_key, owner_user_id, archive_kind,
      project_id, conversation_id, identity_verification_id,
      status, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_file', ?, ?)
    ON CONFLICT(idempotency_key) DO NOTHING
  `).bind(
    input.id, input.idempotencyKey, input.ownerUserId, input.kind,
    projectId, conversationId, verificationId, now, expiresAt,
  ).run();

  if (insert.success && insert.meta.changes === 1) {
    return { status: "created", id: input.id, expiresAt };
  }

  const existing = await db.prepare(`
    SELECT id, owner_user_id, archive_kind, project_id, conversation_id,
      identity_verification_id, status, expires_at
    FROM telegram_file_intake_sessions
    WHERE idempotency_key = ?
    LIMIT 1
  `).bind(input.idempotencyKey).first<{
    id: string; owner_user_id: string; archive_kind: string;
    project_id: string | null; conversation_id: string | null;
    identity_verification_id: string | null; status: string; expires_at: string;
  }>();

  if (!existing || existing.owner_user_id !== input.ownerUserId ||
      existing.archive_kind !== input.kind || existing.project_id !== projectId ||
      existing.conversation_id !== conversationId ||
      existing.identity_verification_id !== verificationId) {
    throw new Error("file_intake_idempotency_conflict");
  }
  if (existing.status !== "awaiting_file" || Date.parse(existing.expires_at) <= Date.parse(now)) {
    throw new Error("file_intake_no_longer_active");
  }
  return { status: "existing", id: existing.id, expiresAt: existing.expires_at };
}
