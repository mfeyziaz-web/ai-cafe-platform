export type ArchiveFileKind =
  | "project_attachment"
  | "conversation_attachment"
  | "portfolio_sample"
  | "project_deliverable"
  | "reference_file"
  | "identity_document";

export type ArchiveDestination = "project_archive" | "identity_archive";

/**
 * Identity documents are always routed to a physically separate private Telegram
 * archive. This is a policy helper only; it does not upload, download, or expose files.
 */
export function getArchiveDestination(kind: ArchiveFileKind): ArchiveDestination {
  return kind === "identity_document" ? "identity_archive" : "project_archive";
}

export interface IdentityArchiveActor {
  accountStatus: "pending" | "active" | "suspended" | "anonymized";
  roles: readonly string[];
}

/**
 * Fail closed: until scoped identity-review permissions are implemented,
 * only an active super_admin can access the identity archive.
 * A generic manager role is deliberately insufficient.
 */
export function canAccessIdentityArchive(actor: IdentityArchiveActor): boolean {
  return actor.accountStatus === "active" && actor.roles.includes("super_admin");
}
