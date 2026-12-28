import { describe, expect, it } from "vitest";
import { parsePrivateStartCommand } from "../src/start-command";

const privateStart = (overrides: Record<string, unknown> = {}) => ({
  update_id: 42,
  message: {
    text: "/start",
    chat: { id: 123456, type: "private" },
    from: { id: 123456, first_name: "Untrusted display name" },
    ...overrides,
  },
});

describe("parsePrivateStartCommand", () => {
  it("extracts only update and Telegram user IDs from a private /start", () => {
    expect(parsePrivateStartCommand(privateStart())).toEqual({
      status: "start",
      updateId: "42",
      telegramUserId: "123456",
    });
  });

  it("accepts the configured bot mention and ignores any deep-link payload", () => {
    expect(parsePrivateStartCommand(privateStart({ text: "/start@AICafeBot referral" }))).toEqual({
      status: "start",
      updateId: "42",
      telegramUserId: "123456",
    });
  });

  it("rejects group and supergroup messages", () => {
    for (const type of ["group", "supergroup", "channel"]) {
      expect(parsePrivateStartCommand(privateStart({
        chat: { id: -100, type },
      }))).toEqual({ status: "ignore", reason: "not_private" });
    }
  });

  it("rejects mismatched private chat and sender IDs", () => {
    expect(parsePrivateStartCommand(privateStart({
      chat: { id: 999, type: "private" },
    }))).toEqual({ status: "ignore", reason: "invalid_update" });
  });

  it("ignores other commands and ordinary text", () => {
    for (const text of ["/help", "hello", "/startled"]) {
      expect(parsePrivateStartCommand(privateStart({ text }))).toEqual({
        status: "ignore",
        reason: "not_start_command",
      });
    }
  });

  it("rejects malformed or unsafe identifiers", () => {
    expect(parsePrivateStartCommand({ update_id: -1, message: {} })).toEqual({
      status: "ignore", reason: "invalid_update",
    });
    expect(parsePrivateStartCommand(privateStart({
      from: { id: Number.MAX_SAFE_INTEGER + 1 },
    }))).toEqual({ status: "ignore", reason: "invalid_update" });
  });
});
