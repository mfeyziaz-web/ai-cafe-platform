import { describe, expect, it } from "vitest";
import { renderTelegramTemplate } from "../src/telegram-message-templates";

describe("Telegram message templates", () => {
  it("renders the pending-registration welcome in Persian without personal data", () => {
    const message = renderTelegramTemplate(
      "welcome.pending_registration",
      "welcome_payload_0123456789abcdef",
    );

    expect(message.text).toContain("ثبت اولیه حساب شما");
    expect(message.text).toContain("وضعیت انتظار");
    expect(message.disableWebPagePreview).toBe(true);
    expect(message.text).not.toContain("welcome_payload_");
  });

  it("rejects unknown templates", () => {
    expect(() => renderTelegramTemplate("welcome.custom", "payload_0123456789"))
      .toThrow("unknown_telegram_template");
  });

  it("rejects malformed payload references", () => {
    expect(() => renderTelegramTemplate("welcome.pending_registration", "chat_id=123"))
      .toThrow("invalid_telegram_template_payload_ref");
  });
});
