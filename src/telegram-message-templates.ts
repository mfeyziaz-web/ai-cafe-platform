export interface RenderedTelegramMessage {
  text: string;
  parseMode?: "HTML" | "MarkdownV2";
  disableWebPagePreview: true;
}

type TemplateRenderer = (payloadRef: string) => RenderedTelegramMessage;

const SAFE_PAYLOAD_REF = /^[a-zA-Z0-9_-]{8,128}$/;

const renderers: Record<string, TemplateRenderer> = {
  "welcome.pending_registration": (payloadRef) => {
    if (!SAFE_PAYLOAD_REF.test(payloadRef)) {
      throw new Error("invalid_telegram_template_payload_ref");
    }

    return {
      text: [
        "سلام!",
        "",
        "ثبت اولیه حساب شما در AICafeBot انجام شد.",
        "حساب شما فعلاً در وضعیت انتظار است و هنوز امکان استفاده از خدمات فعال نشده است.",
        "لطفاً برای ادامه، پیام‌های بعدی همین ربات را دنبال کنید.",
      ].join("\n"),
      disableWebPagePreview: true,
    };
  },
};

/**
 * Renders only allow-listed server-owned templates.
 * No user-supplied text, Telegram identifiers, or arbitrary markup is interpolated.
 * This module performs no network calls and does not send messages.
 */
export function renderTelegramTemplate(
  templateKey: string,
  payloadRef: string,
): RenderedTelegramMessage {
  const renderer = renderers[templateKey];
  if (!renderer) throw new Error("unknown_telegram_template");
  return renderer(payloadRef);
}
