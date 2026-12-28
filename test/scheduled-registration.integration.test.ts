import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const db = (env as unknown as { DB: D1Database }).DB;
const updateId = "930000001";
const telegramUserId = "830000001";
const now = () => new Date().toISOString();

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM telegram_outbox WHERE recipient_user_id IN (SELECT id FROM users WHERE telegram_user_id = ?)")
    .bind(telegramUserId).run();
  await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id = ?")
    .bind(updateId).run();
  await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id = ?")
    .bind(updateId).run();
  await db.prepare("DELETE FROM users WHERE telegram_user_id = ?")
    .bind(telegramUserId).run();
}

describe("D1 integration: scheduled Worker registration path", () => {
  beforeEach(cleanup);

  it("claims a queued private /start and commits the pending account and welcome intent", async () => {
    const receivedAt = now();
    const payload = {
      update_id: Number(updateId),
      message: {
        text: "/start",
        chat: { id: Number(telegramUserId), type: "private" },
        from: { id: Number(telegramUserId), first_name: "Untrusted Name" },
      },
    };

    await db.prepare(`
      INSERT INTO telegram_update_inbox (
        update_id, payload_json, status, received_at, attempt_count
      ) VALUES (?, ?, 'received', ?, 0)
    `).bind(updateId, JSON.stringify(payload), receivedAt).run();

    await worker.scheduled?.({} as ScheduledController, { DB: db });

    const inbox = await db.prepare(
      "SELECT status FROM telegram_update_inbox WHERE update_id = ?",
    ).bind(updateId).first<{ status: string }>();
    expect(inbox?.status).toBe("completed");

    const user = await db.prepare(`
      SELECT display_name, status, locale
      FROM users WHERE telegram_user_id = ?
    `).bind(telegramUserId).first<{
      display_name: string; status: string; locale: string;
    }>();
    expect(user).toEqual({
      display_name: "نام تکمیل‌نشده",
      status: "pending",
      locale: "fa",
    });

    const outbox = await db.prepare(`
      SELECT template_key, status
      FROM telegram_outbox
      WHERE recipient_user_id = (
        SELECT id FROM users WHERE telegram_user_id = ?
      )
    `).bind(telegramUserId).all<{ template_key: string; status: string }>();
    expect(outbox.results).toEqual([{
      template_key: "welcome.pending_registration",
      status: "pending",
    }]);
  });
});
