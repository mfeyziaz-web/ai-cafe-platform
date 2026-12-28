import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/index";

describe("Worker entrypoint", () => {
  it("returns a JSON health response", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/health"),
      {},
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "ai-cafe-platform",
    });
  });

  it("does not expose unimplemented routes", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/not-implemented"),
      {},
    );

    expect(response.status).toBe(404);
  });

  it("rejects non-POST Telegram webhook requests", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/telegram/webhook"),
      {},
    );

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  });

  it("fails closed when the Telegram webhook secret is not configured", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/telegram/webhook", { method: "POST" }),
      {},
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "webhook_not_configured",
    });
  });

  it("rejects an invalid Telegram webhook secret before accessing storage", async () => {
    const env: Env = { TELEGRAM_WEBHOOK_SECRET: "expected-secret" };
    const response = await exports.default.fetch(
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
    const response = await exports.default.fetch(
      new Request("https://example.com/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "expected-secret",
        },
        body: JSON.stringify({ update_id: 123 }),
      }),
      env,
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "webhook_storage_unavailable",
    });
  });
});
