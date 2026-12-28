import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("Worker entrypoint", () => {
  it("returns a JSON health response", async () => {
    const response = await exports.default.fetch(
      new Request("https://example.com/health"),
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
    );

    expect(response.status).toBe(404);
  });
});
