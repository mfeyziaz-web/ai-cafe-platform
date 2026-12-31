import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createTelegramFileIntake } from "../src/telegram-file-intake";
import { createTelegramFileIntakeHandler } from "../src/telegram-file-intake-handler";

const db = (env as unknown as { DB: D1Database }).DB;
const prefix = "file_route_it_";
const stamp = "2026-12-29T10:00:00.000Z";

async function cleanup() {
  await db.prepare("DELETE FROM telegram_archive_transfer_jobs WHERE idempotency_key LIKE 'file_intake_880%'").run();
  await db.prepare("DELETE FROM telegram_file_intake_sessions WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM identity_verifications WHERE id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM user_roles WHERE user_id LIKE ?").bind(prefix + "%").run();
  await db.prepare("DELETE FROM users WHERE id LIKE ?").bind(prefix + "%").run();
}
async function seed() {
  await db.prepare("INSERT INTO users (id, telegram_user_id, display_name, status, created_at, updated_at) VALUES (?, '993001', 'Owner', 'active', ?, ?)")
    .bind(prefix + "owner001", stamp, stamp).run();
  await db.prepare("INSERT INTO identity_verifications (id, user_id, status, created_at) VALUES (?, ?, 'pending', ?)")
    .bind(prefix + "verify001", prefix + "owner001", stamp).run();
  await createTelegramFileIntake(db, {
    id: prefix + "intake001", idempotencyKey: prefix + "intake-key",
    ownerUserId: prefix + "owner001", kind: "identity_document",
    identityVerificationId: prefix + "verify001", now: stamp,
  });
}
function update(updateId: number) {
  return {
    update_id: updateId,
    message: {
      message_id: 501, chat: { id: 993001, type: "private" }, from: { id: 993001 },
      document: { file_id: "telegram-file-id-test", file_size: 2048, mime_type: "application/pdf" },
    },
  };
}
beforeEach(async () => { await cleanup(); await seed(); });

describe("Telegram file intake routing", () => {
  it("atomically consumes the explicit identity context and queues identity archive transfer", async () => {
    const handler = createTelegramFileIntakeHandler(db);
    const result = await handler(update(88001), { updateId: "88001", receivedAt: stamp });
    const statements = result.domainEffects;
    expect(statements).toHaveLength(2);
    await db.batch(statements);

    const session = await db.prepare("SELECT status, consumed_by_update_id FROM telegram_file_intake_sessions WHERE id = ?")
      .bind(prefix + "intake001").first<{ status: string }>();
    const job = await db.prepare("SELECT archive_destination, archive_kind, source_telegram_file_id, source_file_size_bytes FROM telegram_archive_transfer_jobs WHERE id = ?")
      .bind("archive_job_88001").first<Record<string, unknown>>();
    expect(session?.status).toBe("consumed");
    expect(session?.consumed_by_update_id).toBe("88001");
    expect(job).toEqual({
      archive_destination: "identity_archive", archive_kind: "identity_document",
      source_telegram_file_id: "telegram-file-id-test", source_file_size_bytes: 2048,
    });
  });

  it("does not create a second transfer after the intake slot is consumed", async () => {
    const handler = createTelegramFileIntakeHandler(db);
    await db.batch((await handler(update(88002), { updateId: "88002", receivedAt: stamp })).domainEffects);
    const second = await handler(update(88003), { updateId: "88003", receivedAt: stamp });
    expect(second.domainEffects).toHaveLength(0);
  });

  it("binds a consumed intake slot to exactly one competing Telegram update", async () => {
    const handler = createTelegramFileIntakeHandler(db);
    const first = await handler(update(88006), { updateId: "88006", receivedAt: stamp });
    const competing = await handler(update(88007), { updateId: "88007", receivedAt: stamp });
    await db.batch(first.domainEffects);
    await db.batch(competing.domainEffects);
    const jobs = await db.prepare(
      "SELECT id FROM telegram_archive_transfer_jobs WHERE idempotency_key IN ('file_intake_88006', 'file_intake_88007') ORDER BY id",
    ).all<{ id: string }>();
    expect(jobs.results).toHaveLength(1);
    expect(jobs.results?.[0]?.id).toBe("archive_job_88006");
  });

  it("does not accept a file from a different Telegram account", async () => {
    const handler = createTelegramFileIntakeHandler(db);
    const mismatch = update(88004);
    mismatch.message.from.id = 993002;
    expect((await handler(mismatch, { updateId: "88004", receivedAt: stamp })).domainEffects).toHaveLength(0);
  });

  it("does not infer an archive kind when no explicit intake exists", async () => {
    await db.prepare("DELETE FROM telegram_file_intake_sessions WHERE id = ?").bind(prefix + "intake001").run();
    const handler = createTelegramFileIntakeHandler(db);
    expect((await handler(update(88005), { updateId: "88005", receivedAt: stamp })).domainEffects).toHaveLength(0);
  });
});
