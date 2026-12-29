import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";

function makeDb(changes: number): D1Database {
  return {
    prepare: () => ({
      bind: () => ({
        run: async () => ({ success: true, meta: { changes } }),
      }),
    }),
  } as unknown as D1Database;
}

function makeScheduledDb(statements: string[]): D1Database {
  return {
    prepare: (query: string) => {
      statements.push(query);
      return {
        bind: () => ({
          run: async () => ({ success: true, meta: { changes: 0 } }),
          all: async () => ({ success: true, results: [] }),
        }),
      };
    },
  } as unknown as D1Database;
}

function webhookRequest(body: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request("https://example.com/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "expected-secret",
      ...extraHeaders,
    },
    body,
  });
}

describe("Worker entrypoint", () => {
  it("keeps scheduled processing inert when the D1 binding is absent", async () => {
    await expect(worker.scheduled?.({} as ScheduledController, {})).resolves.toBeUndefined();
  });

  it("recovers expired outbox leases before processing the inbox", async () => {
    const statements: string[] = [];
    const env: Env = { DB: makeScheduledDb(statements) };

    await expect(worker.scheduled?.({} as ScheduledController, env)).resolves.toBeUndefined();

    const regularOutboxRecovery = statements.findIndex((sql) =>
      sql.includes("UPDATE telegram_outbox") && sql.includes("SET status = 'unknown'"),
    );
    const interactiveOutboxRecovery = statements.findIndex((sql) =>
      sql.includes("UPDATE telegram_outbox_operations") && sql.includes("SET status = 'unknown'"),
    );
    const inboxProcessing = statements.findIndex((sql) =>
      sql.includes("UPDATE telegram_update_inbox"),
    );

    expect(regularOutboxRecovery).toBeGreaterThanOrEqual(0);
    expect(interactiveOutboxRecovery).toBeGreaterThan(regularOutboxRecovery);
    expect(inboxProcessing).toBeGreaterThan(interactiveOutboxRecovery);
  });

  it("returns a JSON health response", async () => {
    const response = await worker.fetch(new Request("https://example.com/health"), {});
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "ai-cafe-platform",
    });
  });

  it("does not expose unimplemented routes", async () => {
    const response = await worker.fetch(new Request("https://example.com/not-implemented"), {});
    expect(response.status).toBe(404);
  });

  it("rejects non-POST Telegram webhook requests", async () => {
    const response = await worker.fetch(new Request("https://example.com/telegram/webhook"), {});
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("fails closed when the Telegram webhook secret is not configured", async () => {
    const response = await worker.fetch(
      new Request("https://example.com/telegram/webhook", { method: "POST" }),
      {},
    );
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "webhook_not_configured" });
  });

  it("rejects an invalid Telegram webhook secret before accessing storage", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret" };
    const response = await worker.fetch(
      new Request("https://example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "wrong-secret",
        },
        body: JSON.stringify({ update_id: 123 }),
      }),
      env,
    );
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
  });

  it("does not accept an authenticated webhook without its D1 inbox binding", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret" };
    const response = await worker.fetch(webhookRequest(JSON.stringify({ update_id: 123 })), env);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "webhook_storage_unavailable" });
  });

  it("rejects non-JSON webhook content", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(1) };
    const response = await worker.fetch(
      webhookRequest("update_id=123", { "content-type": "text/plain" }),
      env,
    );
    expect(response.status).toBe(415);
  });

  it("rejects malformed JSON", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(1) };
    const response = await worker.fetch(webhookRequest("{invalid"), env);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_json" });
  });

  it("rejects updates without a valid non-negative safe integer update_id", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(1) };
    for (const update of [{}, { update_id: -1 }, { update_id: 1.5 }, { update_id: Number.MAX_SAFE_INTEGER + 1 }]) {
      const response = await worker.fetch(webhookRequest(JSON.stringify(update)), env);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_telegram_update" });
    }
  });

  it("rejects webhook bodies larger than 64 KiB", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(1) };
    const response = await worker.fetch(
      webhookRequest(JSON.stringify({ update_id: 123, data: "x".repeat(65 * 1024) })),
      env,
    );
    expect(response.status).toBe(413);
  });

  it("stores a valid Telegram update and reports it as new", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(1) };
    const response = await worker.fetch(
      webhookRequest(JSON.stringify({ update_id: 123, message: { text: "hello" } })),
      env,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: false });
  });

  it("reports an already stored Telegram update as a duplicate", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret", DB: makeDb(0) };
    const response = await worker.fetch(
      webhookRequest(JSON.stringify({ update_id: 123, message: { text: "hello" } })),
      env,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, duplicate: true });
  });
});
