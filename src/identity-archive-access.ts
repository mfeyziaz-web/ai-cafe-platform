import type { IdentityArchiveActor } from "./file-archive-policy";

export type IdentityArchiveDenialReason =
  | "user_not_found"
  | "account_inactive"
  | "insufficient_role"
  | "authorization_unavailable";

export type IdentityArchiveAccessResult =
  | { allowed: true; actorUserId: string }
  | { allowed: false; reason: IdentityArchiveDenialReason };

/**
 * Authorization boundary for the identity archive.
 *
 * IMPORTANT: trustedTelegramUserId must come only from an update received
 * through the secret-validated Telegram webhook and a verified Telegram
 * actor field. Never pass a request-body/query-string user ID here.
 *
 * This helper deliberately does not fetch or return archive file metadata.
 * Callers must still enforce authorization before any archive read/write.
 */
export async function authorizeIdentityArchiveAccess(
  db: D1Database,
  trustedTelegramUserId: string,
  now = new Date().toISOString(),
): Promise<IdentityArchiveAccessResult> {
  if (!trustedTelegramUserId || !/^\d+$/.test(trustedTelegramUserId)) {
    return { allowed: false, reason: "authorization_unavailable" };
  }

  let actorUserId: string | null = null;
  let reason: IdentityArchiveDenialReason | null = null;

  try {
    const user = await db.prepare(
      "SELECT id, status FROM users WHERE telegram_user_id = ? LIMIT 1",
    ).bind(trustedTelegramUserId).first<{ id: string; status: IdentityArchiveActor["accountStatus"] }>();

    if (!user) {
      reason = "user_not_found";
    } else {
      actorUserId = user.id;
      if (user.status !== "active") {
        reason = "account_inactive";
      } else {
        const role = await db.prepare(
          "SELECT 1 AS allowed FROM user_roles WHERE user_id = ? AND role = 'super_admin' LIMIT 1",
        ).bind(user.id).first<{ allowed: number }>();
        if (!role) reason = "insufficient_role";
      }
    }

    const allowed = reason === null;
    await db.prepare(
      `INSERT INTO audit_events (
        id, actor_id, action, entity_type, entity_id, reason, metadata_redacted, created_at
      ) VALUES (?, ?, ?, 'identity_archive', NULL, ?, NULL, ?)`,
    ).bind(
      `identity_archive_${crypto.randomUUID()}`,
      actorUserId,
      allowed ? "identity_archive_access_granted" : "identity_archive_access_denied",
      reason,
      now,
    ).run();

    return allowed
      ? { allowed: true, actorUserId: actorUserId as string }
      : { allowed: false, reason: reason as IdentityArchiveDenialReason };
  } catch {
    // Audit is mandatory: if the authorization or audit store is unavailable,
    // access is denied. No file operation may proceed on this result.
    return { allowed: false, reason: "authorization_unavailable" };
  }
}
