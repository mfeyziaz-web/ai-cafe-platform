import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";

const db = (env as unknown as { DB: D1Database }).DB;
const p = "domain_guard_it_";
const at = "2026-12-28T20:10:00.000Z";

async function cleanup(): Promise<void> {
  for (const table of [
    "message_file_links", "conversation_messages", "conversations",
    "project_file_links", "proposal_negotiations", "proposal_versions",
    "proposals", "projects", "telegram_project_archive_files",
    "categories", "users",
  ]) {
    await db.prepare(`DELETE FROM ${table} WHERE id LIKE ?`).bind(p + "%").run();
  }
}

async function seed(): Promise<void> {
  for (const [id, tid] of [[p+"employer","982001"],[p+"specialist","982002"],[p+"outsider","982003"]]) {
    await db.prepare(
      "INSERT INTO users (id,telegram_user_id,display_name,status,created_at,updated_at) VALUES (?,?,?,'active',?,?)",
    ).bind(id,tid,id,at,at).run();
  }
  await db.prepare("INSERT INTO categories (id,slug,name) VALUES (?,?,?)").bind(p+"category",p+"category","Test").run();
  await db.prepare(`INSERT INTO projects
    (id,employer_user_id,category_id,title,description,budget_type,budget_fixed,currency,created_at,updated_at)
    VALUES (?,?,?,'T','D','fixed',100,'USD',?,?)`).bind(p+"project",p+"employer",p+"category",at,at).run();
  await db.prepare(`INSERT INTO proposals
    (id,project_id,specialist_user_id,price_amount,currency,estimated_duration_value,estimated_duration_unit,created_at,updated_at)
    VALUES (?,?,?,90,'USD',1,'day',?,?)`).bind(p+"proposal",p+"project",p+"specialist",at,at).run();
  await db.prepare(`INSERT INTO conversations
    (id,project_id,employer_user_id,specialist_user_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?)`).bind(p+"conversation",p+"project",p+"employer",p+"specialist",at,at).run();
}

beforeEach(async () => { await cleanup(); await seed(); });

describe("D1 integration: authorization cannot be bypassed by UPDATE", () => {
  it("rejects changing an existing conversation message sender to an outsider", async () => {
    await db.prepare(`INSERT INTO conversation_messages
      (id,conversation_id,sender_user_id,message_type,body_text,created_at)
      VALUES (?,?,?,'text','ok',?)`).bind(p+"message",p+"conversation",p+"specialist",at).run();
    await expect(db.prepare("UPDATE conversation_messages SET sender_user_id=? WHERE id=?")
      .bind(p+"outsider",p+"message").run()).rejects.toThrow();
  });

  it("rejects proposal history attributed to a non-party", async () => {
    await expect(db.prepare(`INSERT INTO proposal_versions
      (id,proposal_id,version_no,content_json,changed_by_user_id,created_at)
      VALUES (?,?,1,'{}',?,?)`).bind(p+"version",p+"proposal",p+"outsider",at).run()).rejects.toThrow();
  });

  it("rejects moving an existing project file link to an unauthorized uploader", async () => {
    await db.prepare(`INSERT INTO telegram_project_archive_files
      (id,archive_kind,owner_user_id,telegram_file_id,telegram_message_id,created_at)
      VALUES (?,'project_attachment',?,?,?,?)`).bind(p+"file",p+"employer","file_guard","message_guard",at).run();
    await db.prepare(`INSERT INTO project_file_links
      (id,project_id,archive_file_id,uploaded_by_user_id,purpose,created_at)
      VALUES (?,?,?,?,'attachment',?)`).bind(p+"link",p+"project",p+"file",p+"employer",at).run();
    await expect(db.prepare("UPDATE project_file_links SET uploaded_by_user_id=? WHERE id=?")
      .bind(p+"outsider",p+"link").run()).rejects.toThrow();
  });
});
