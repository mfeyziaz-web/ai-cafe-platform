import { describe, expect, it } from "vitest";
import { classifyTelegramPrivateFileMessage } from "../src/telegram-private-file";

describe("classifyTelegramPrivateFileMessage", () => {
  it("extracts a private document without inferring its archive purpose", () => {
    expect(classifyTelegramPrivateFileMessage({
      message_id: 71,
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789 },
      document: {
        file_id: "opaque-file-id",
        file_unique_id: "not-retained",
        file_size: 4096,
        mime_type: "application/pdf",
        file_name: "identity-card.pdf",
      },
      caption: "private caption",
    })).toEqual({
      status: "file_candidate",
      candidate: {
        kind: "document",
        ownerTelegramUserId: "123456789",
        sourceChatId: "123456789",
        sourceMessageId: "71",
        telegramFileId: "opaque-file-id",
        mimeType: "application/pdf",
        fileSizeBytes: 4096,
      },
    });
  });

  it("selects the largest Telegram photo size", () => {
    expect(classifyTelegramPrivateFileMessage({
      message_id: 72,
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789 },
      photo: [
        { file_id: "small", width: 90, height: 90, file_size: 1000 },
        { file_id: "large", width: 900, height: 900, file_size: 90000 },
      ],
    })).toMatchObject({
      status: "file_candidate",
      candidate: { kind: "photo", telegramFileId: "large", fileSizeBytes: 90000 },
    });
  });

  it("does not treat group or channel messages as private user uploads", () => {
    expect(classifyTelegramPrivateFileMessage({
      message_id: 73,
      chat: { id: -1001234567890, type: "supergroup" },
      from: { id: 123456789 },
      document: { file_id: "opaque-file-id" },
    })).toEqual({ status: "not_a_private_file" });
  });

  it("rejects a private message whose sender does not match the chat owner", () => {
    expect(classifyTelegramPrivateFileMessage({
      message_id: 74,
      chat: { id: 123456789, type: "private" },
      from: { id: 987654321 },
      document: { file_id: "opaque-file-id" },
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
  });

  it("rejects malformed, multiple, or unsupported attachment shapes", () => {
    const base = {
      message_id: 75,
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789 },
    };
    expect(classifyTelegramPrivateFileMessage({
      ...base, document: { file_id: "doc" }, photo: [{ file_id: "photo" }],
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
    expect(classifyTelegramPrivateFileMessage({
      ...base, document: { file_id: "" },
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
    expect(classifyTelegramPrivateFileMessage({
      ...base, photo: [],
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
    expect(classifyTelegramPrivateFileMessage({
      ...base, document: { file_id: "doc", file_size: -1 },
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
    expect(classifyTelegramPrivateFileMessage({
      ...base, video: { file_id: "video" },
    })).toEqual({ status: "not_a_private_file" });
  });

  it("does not echo filenames, captions, or file_unique_id in its result", () => {
    const result = classifyTelegramPrivateFileMessage({
      message_id: 76,
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789 },
      document: {
        file_id: "opaque-file-id",
        file_unique_id: "private-unique-id",
        file_name: "sensitive-document-name.pdf",
      },
      caption: "sensitive caption",
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("private-unique-id");
    expect(serialized).not.toContain("sensitive-document-name");
    expect(serialized).not.toContain("sensitive caption");
  });

  it("rejects unsafe Telegram identifiers", () => {
    expect(classifyTelegramPrivateFileMessage({
      message_id: Number.MAX_SAFE_INTEGER + 1,
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789 },
      document: { file_id: "opaque-file-id" },
    })).toEqual({ status: "unsupported_or_ambiguous_file" });
  });
});
