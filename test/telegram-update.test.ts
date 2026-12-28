import { describe, expect, it } from "vitest";
import { classifyTelegramUpdate } from "../src/telegram-update";

describe("classifyTelegramUpdate", () => {
  it("recognizes a text message without returning its private contents", () => {
    expect(
      classifyTelegramUpdate({
        update_id: 12,
        message: { message_id: 1, text: "private text", from: { id: 99 } },
      }),
    ).toEqual({ status: "recognized", updateId: 12, kind: "message" });
  });

  it("recognizes callback queries", () => {
    expect(
      classifyTelegramUpdate({
        update_id: 13,
        callback_query: { id: "opaque", data: "private callback data" },
      }),
    ).toEqual({ status: "recognized", updateId: 13, kind: "callback_query" });
  });

  it("recognizes supported update kinds independently of payload fields", () => {
    for (const kind of ["edited_message", "inline_query", "pre_checkout_query", "chat_member"]) {
      expect(classifyTelegramUpdate({ update_id: 14, [kind]: {} })).toEqual({
        status: "recognized",
        updateId: 14,
        kind,
      });
    }
  });

  it("classifies a structurally valid but not-yet-supported update without echoing its key", () => {
    expect(
      classifyTelegramUpdate({ update_id: 15, future_private_update: { value: "secret" } }),
    ).toEqual({ status: "unsupported", updateId: 15 });
  });

  it("rejects missing, invalid or unsafe update identifiers", () => {
    for (const value of [
      null,
      [],
      {},
      { update_id: -1, message: {} },
      { update_id: 1.2, message: {} },
      { update_id: Number.MAX_SAFE_INTEGER + 1, message: {} },
    ]) {
      expect(classifyTelegramUpdate(value)).toEqual({ status: "malformed" });
    }
  });

  it("rejects updates with no event or multiple event keys", () => {
    expect(classifyTelegramUpdate({ update_id: 16 })).toEqual({ status: "malformed" });
    expect(
      classifyTelegramUpdate({ update_id: 17, message: {}, callback_query: {} }),
    ).toEqual({ status: "malformed" });
  });

  it("rejects non-object event payloads", () => {
    expect(classifyTelegramUpdate({ update_id: 18, message: "not-an-object" })).toEqual({
      status: "malformed",
    });
    expect(classifyTelegramUpdate({ update_id: 19, message: null })).toEqual({
      status: "malformed",
    });
  });
});
