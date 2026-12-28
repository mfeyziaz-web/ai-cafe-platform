import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { processClaimedInboxUpdate } from "../src/inbox-processor";
import { createStartRegistrationHandler } from "../src/start-registration";

const db = (env as unknown as { DB: D1Database }).DB;
const updatePrefix = "920000000";
const telegramUserId = "820000001";
const baseTime = "2026-12-28T20:00:00.000Z";

function update(updateId: string, userId = telegramUserId) {
  return {
    update_id: Number(updateId),
    message: {
      text: "/start",
      chat: { id: Number(userId), type: "private" },
      from: { id: Number(userId), first_name: "Untrusted Telegram Name" },
    },
  };
}

async function seedClaimedInbox(updateId: string, payload: unknown) {
  const leaseToken = `registration_lease_${updateId}`;
  const leaseExpiresAt = new Date(Date.parse(baseTime) + 60_000).toISOString();
  const payloadJson = JSON.stringify(payload);
  await db.prepare(`
    INSERT INTO telegram_update_inbox (
      update_id, payload_json, status, received_at, attempt_count,
      lease_token, lease_expires_at, last_attempt_at
    ) VALUES (?, ?, 'processing', ?, 1, ?, ?, ?)
  `).bind(updateId, payloadJson, baseTime, leaseToken, leaseExpiresAt, baseTime).run();
  return {
    update_id: updateId,
    payload_json: payloadJson,
    attempt_count: 1,
    received_at: baseTime,
    lease_token: leaseToken,
    lease_expires_at: leaseExpiresAt,
  };
}

async function processStart(updateId: string, payload: unknown): Promise<void> {
  const claimed = await seedClaimedInbox(updateId, payload);
  const handler = createStartRegistrationHandler(db, { now: () => baseTime });
  const result = await processClaimedInboxUpdate(db, claimed, {
    now: baseTime,
    handlers: { message: handler },
  });
  expect(result.status).toBe("committed");
}

async function cleanup(): Promise<void> {
  await db.prepare("DELETE FROM telegram_outbox WHERE idempotency_key LIKE 'welcome_%'").run();
  await db.prepare("DELETE FROM processed_telegram_updates WHERE update_id LIKE ?")
    .bind(`${updatePrefix}%`).run();
  await db.prepare("DELETE FROM telegram_update_inbox WHERE update_id LIKE ?")
    .bind(`${updatePrefix}%`).run();
  await db.prepare("DELETE FROM users WHERE telegram_user_id = ?").bind(telegramUserId).run();
}

describe("D1 integration: pending registration from private /start", () => {
  beforeEach(cleanup);

  it("creates one pending account and one welcome outbox intent without profile data or roles", async () => {
    await processStart(`${updatePrefix}001`, update(`${updatePrefix}001`));

    const user = await db.prepare(`
      SELECT id, telegram_user_id, display_name, status, locale
      FROM users WHERE telegram_user_id = ?
    `).bind(telegramUserId).first<{
      id: string; telegram_user_id: string; display_name: string; status: string; locale: string;
    }>();

    expect(user).toMatchObject({
      telegram_user_id: telegramUserId,
      display_name: "نام تکمیل‌نشده",
      status: "pending",
      locale: "fa",
    });
    expect(user?.id).not.toContain(telegramUserId);

    const roles = await db.prepare(
      "SELECT role FROM user_roles WHERE user_id = ?",
    ).bind(user?.id).all();
    expect(roles.results).toHaveLength(0);

    const outbox = await db.prepare(`
      SELECT recipient_user_id, template_key, status
      FROM telegram_outbox WHERE idempotency_key LIKE 'welcome_%'
    `).all<{ recipient_user_id: string; template_key: string; status: string }>();
    expect(outbox.results).toHaveLength(1);
    expect(outbox.results[0]).toMatchObject({
      recipient_user_id: user?.id,
      template_key: "welcome.pending_registration",
      status: "pending",
    });
  });

  it("does not create another account or welcome intent for a later /start update", async () => {
    await processStart(`${updatePrefix}002`, update(`${updatePrefix}002`));
    await processStart(`${updatePrefix}003`, update(`${updatePrefix}003`));

    const users = await db.prepare(
      "SELECT id FROM users WHERE telegram_user_id = ?",
    ).bind(telegramUserId).all();
    const messages = await db.prepare(
      "SELECT id FROM telegram_outbox WHERE idempotency_key LIKE 'welcome_%'",
    ).all();

    expect(users.results).toHaveLength(1);
    expect(messages.results).toHaveLength(1);
  });

  it("does not reactivate or overwrite an existing suspended account", async () => {
    await db.prepare(`
      INSERT INTO users (
        id, telegram_user_id, display_name, status, locale, created_at, updated_at
      ) VALUES ('user_existing_suspended', ?, 'Existing Name', 'suspended', 'fa', ?, ?)
    `).bind(telegramUserId, baseTime, baseTime).run();

    await processStart(`${updatePrefix}004`, update(`${updatePrefix}004`));

    const user = await db.prepare(
      "SELECT id, display_name, status FROM users WHERE telegram_user_id = ?",
    ).bind(telegramUserId).first<{ id: string; display_name: string; status: string }>();
    const messages = await db.prepare(
      "SELECT id FROM telegram_outbox WHERE idempotency_key LIKE 'welcome_%'",
    ).all();

    expect(user).toEqual({
      id: "user_existing_suspended",
      display_name: "Existing Name",
      status: "suspended",
    });
    expect(messages.results).toHaveLength(0);
  });
});
