import { describe, expect, it } from "vitest";
import {
  canAccessIdentityArchive,
  getArchiveDestination,
  type ArchiveFileKind,
} from "../src/file-archive-policy";

describe("Telegram file archive policy", () => {
  it("routes identity documents only to the separate identity archive", () => {
    expect(getArchiveDestination("identity_document")).toBe("identity_archive");
  });

  it("routes non-identity files to the project archive", () => {
    const kinds: ArchiveFileKind[] = [
      "project_attachment",
      "conversation_attachment",
      "portfolio_sample",
      "project_deliverable",
      "reference_file",
    ];
    for (const kind of kinds) {
      expect(getArchiveDestination(kind)).toBe("project_archive");
    }
  });

  it("allows only active super administrators to access identity archive for now", () => {
    expect(canAccessIdentityArchive({
      accountStatus: "active",
      roles: ["super_admin"],
    })).toBe(true);
  });

  it("fails closed for ordinary managers until scoped review grants exist", () => {
    expect(canAccessIdentityArchive({
      accountStatus: "active",
      roles: ["manager"],
    })).toBe(false);
  });

  it("denies suspended, pending and anonymized super administrators", () => {
    for (const accountStatus of ["pending", "suspended", "anonymized"] as const) {
      expect(canAccessIdentityArchive({
        accountStatus,
        roles: ["super_admin"],
      })).toBe(false);
    }
  });

  it("does not grant access based on unrelated roles", () => {
    expect(canAccessIdentityArchive({
      accountStatus: "active",
      roles: ["employer", "specialist"],
    })).toBe(false);
  });
});
