import { describe, expect, it } from "vitest";
import { parseSpecialistCategoryCallback } from "../src/specialist-category-callback";

const categoryId = "category_123";
function update(overrides: Record<string, unknown> = {}) {
  return {
    update_id: 501,
    callback_query: {
      id: "callback_1",
      from: { id: 123456 },
      message: { message_id: 10, chat: { id: 123456, type: "private" } },
      data: `sc1:add:${categoryId}`,
      ...overrides,
    },
  };
}

describe("specialist category Telegram callback parsing", () => {
  it("accepts a valid add callback and derives identity from Telegram sender", () => {
    expect(parseSpecialistCategoryCallback(update())).toEqual({
      status: "action",
      action: "add",
      categoryId,
      page: 0,
      telegramUserId: "123456",
      callbackQueryId: "callback_1",
      telegramMessageId: "10",
    });
  });

  it("preserves the current page when a category is selected", () => {
    expect(parseSpecialistCategoryCallback(update({
      data: `sc1:add:${categoryId}:12`,
    }))).toEqual({
      status: "action",
      action: "add",
      categoryId,
      page: 12,
      telegramUserId: "123456",
      callbackQueryId: "callback_1",
      telegramMessageId: "10",
    });
  });

  it("accepts remove callbacks", () => {
    expect(parseSpecialistCategoryCallback(update({
      data: `sc1:remove:${categoryId}`,
    }))).toEqual({
      status: "action",
      action: "remove",
      categoryId,
      page: 0,
      telegramUserId: "123456",
      callbackQueryId: "callback_1",
      telegramMessageId: "10",
    });
  });

  it("requires valid callback and message targets for add/remove actions", () => {
    expect(parseSpecialistCategoryCallback(update({ id: "" }))).toEqual({ status: "ignore" });
    expect(parseSpecialistCategoryCallback(update({
      message: { chat: { id: 123456, type: "private" } },
    }))).toEqual({ status: "ignore" });
    expect(parseSpecialistCategoryCallback(update({
      message: { message_id: 0, chat: { id: 123456, type: "private" } },
    }))).toEqual({ status: "ignore" });
  });

  it("accepts page navigation with validated callback and message targets", () => {
    expect(parseSpecialistCategoryCallback(update({ data: "sc1:page:12" }))).toEqual({
      status: "page",
      page: 12,
      telegramUserId: "123456",
      callbackQueryId: "callback_1",
      telegramMessageId: "10",
    });
    for (const data of ["sc1:page:-1", "sc1:page:01", "sc1:page:100000", "sc1:page:1:extra"]) {
      expect(parseSpecialistCategoryCallback(update({ data }))).toEqual({ status: "ignore" });
    }
  });

  it("rejects page callbacks without valid Telegram operation targets", () => {
    expect(parseSpecialistCategoryCallback(update({ data: "sc1:page:1", id: "" })))
      .toEqual({ status: "ignore" });
    expect(parseSpecialistCategoryCallback(update({
      data: "sc1:page:1",
      message: { chat: { id: 123456, type: "private" } },
    }))).toEqual({ status: "ignore" });
  });

  it("rejects group callbacks and mismatched chat identities", () => {
    expect(parseSpecialistCategoryCallback(update({
      message: { message_id: 10, chat: { id: -100, type: "group" } },
    }))).toEqual({ status: "ignore" });
    expect(parseSpecialistCategoryCallback(update({
      message: { message_id: 10, chat: { id: 999, type: "private" } },
    }))).toEqual({ status: "ignore" });
  });

  it("rejects malformed, oversized, and untrusted callback payloads", () => {
    for (const data of [
      "sc1:add:short",
      "sc1:delete:category_123",
      "sc1:add:category_123:other",
      "sc1:add:category_123".padEnd(65, "x"),
      "sc1:add:../../etc",
    ]) {
      expect(parseSpecialistCategoryCallback(update({ data }))).toEqual({ status: "ignore" });
    }
  });

  it("does not accept user identity embedded in callback data", () => {
    expect(parseSpecialistCategoryCallback(update({
      data: "sc1:add:category_123:999:unexpected",
    }))).toEqual({ status: "ignore" });
  });
});
