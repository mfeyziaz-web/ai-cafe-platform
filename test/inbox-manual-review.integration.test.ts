import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

const db = (env as unknown as { DB: D1Database }).DB;

describe("D1 migration: inbox manual-review state", () => {
  const updateId = "719999999001";

  beforeEach(async () => {
    await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id = ?")
      .bind(updateId).run();
  });

  it("accepts needs_review and preserves the inbox indexes and fencing triggers", async () => {
    await db.prepare(`
      INSERT INTO telegram_update_inbox (
        update_id, payload_json, status, received_at, error_code
      ) VALUES (?, '', 'needs_review', ?, 'handler_not_configured')
    `).bind(updateId, new Date().toISOString()).run();

    const row = await db.prepare(
      "SELECT status, error_code FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string; error_code: string }>();
    expect(row).toEqual({
      status: "needs_review",
      error_code: "handler_not_configured",
    });

    const indexes = await db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND tbl_name = 'telegram_update_inbox'
        AND name NOT LIKE 'sqlite_autoindex_%'
    `).all<{ name: string }>();
    expect(indexes.results.map((item) => item.name).sort()).toEqual([
      "idx_telegram_inbox_expired_lease",
      "idx_telegram_inbox_retry_due",
      "idx_telegram_inbox_status_received",
    ]);

    const triggers = await db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'trigger'
        AND name IN (
          'trg_telegram_inbox_completion_guard',
          'trg_processed_update_requires_valid_inbox_lease'
        )
    `).all<{ name: string }>();
    expect(triggers.results.map((item) => item.name).sort()).toEqual([
      "trg_processed_update_requires_valid_inbox_lease",
      "trg_telegram_inbox_completion_guard",
    ]);
  });

  it("continues rejecting arbitrary inbox statuses", async () => {
    await expect(db.prepare(`
      INSERT INTO telegram_update_inbox (
        update_id, payload_json, status, received_at
      ) VALUES (?, '', 'unknown_state', ?)
    `).bind(updateId, new Date().toISOString()).run()).rejects.toThrow();
  });
});
