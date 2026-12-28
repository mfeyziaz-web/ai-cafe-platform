# پایه پردازشگر Inbox

این مرحله فقط یک orchestrator امن برای **یک Update که قبلاً claim شده** اضافه می‌کند؛ خودش claim زمان‌بندی‌شده انجام نمی‌دهد و هیچ تماس شبکه‌ای با Telegram ندارد.

## رفتار

- JSON خراب، Update بدساخت و شناسه ناسازگار با کد ثابت و غیرحساس به وضعیت failed می‌روند. نوع Update ناشناخته یا نوع شناخته‌شده بدون handler به `needs_review` منتقل می‌شود؛ payload طبق سیاست عمومی ۲۴ ساعت تا زمان purge در دیتابیس فعال باقی می‌ماند.
- اگر نوع Update شناخته‌شده باشد اما handler ثبت نشده باشد، با `handler_not_configured` به failed می‌رود؛ completed نمی‌شود.
- فقط خطایی که handler صریحاً با `RetryableInboxProcessingError` اعلام کند retry می‌شود.
- backoff نمایی از ۵ ثانیه، با سقف ۵ دقیقه و حداکثر ۵ تلاش است؛ رسیدن به سقف به failed منتهی می‌شود.
- اثرهای دامنه‌ای آماده‌شده توسط handler فقط از مسیر `commitInboxDomainEffects` ثبت می‌شوند؛ marker، اثرها و تکمیل Inbox در یک D1 batch قرار می‌گیرند.
- خطای commit اتمیک عمداً swallow نمی‌شود و به fail/retry تبدیل نمی‌شود؛ lease منقضی می‌شود تا claim بعدی پس از بازیابی بتواند تصمیم امن بگیرد.
- handler مجاز است statementهای Outbox را با `prepareOutboxMessage` بسازد و آن‌ها را در `domainEffects` برگرداند؛ ارسال شبکه‌ای در این مرحله وجود ندارد.

## مرزهای فعال‌سازی

در این commit هیچ handler دامنه‌ای ثبت نشده است؛ بنابراین Update شناخته‌شده بدون handler به `needs_review` منتقل می‌شود و هیچ Update واقعی با این orchestrator به اثر دامنه‌ای منتهی نمی‌شود. sender تلگرام، Cron پردازش، webhook واقعی، token/secret و Production deployment خارج از محدوده‌اند. این کد زیرساخت و تست واحد است، نه مجوز فعال‌سازی پردازش واقعی.
