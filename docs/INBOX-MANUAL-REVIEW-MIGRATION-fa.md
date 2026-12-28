# Migration 0008 — وضعیت رسیدگی مدیریتی Inbox

## تغییر

Migration شمارهٔ ۰۰۰۸ جدول `telegram_update_inbox` را بازسازی می‌کند تا وضعیت `needs_review` به CHECK constraint اضافه شود. این وضعیت برای Update ناشناخته یا Update فاقد handler است که نباید موفق محسوب شود یا وارد retry خودکار شود.

## حفظ داده و کنترل‌های امنیتی

- تمام ستون‌ها و مقادیر موجود کپی می‌شوند.
- شمارنده تلاش، زمان‌بندی retry و lease metadata حفظ می‌شوند.
- سه index عملیاتی Inbox دوباره ساخته می‌شوند.
- پیش از بازسازی جدول، trigger وابستهٔ `trg_processed_update_requires_valid_inbox_lease` موقتاً حذف و پس از ایجاد جدول جدید با همان شرط اعتبارسنجی migration شمارهٔ ۰۰۰۷ بازسازی می‌شود.
- trigger تکمیل اتمیک Inbox با شرط ساعت پایگاه داده از migration شمارهٔ ۰۰۰۶ دوباره ساخته می‌شود.
- هیچ‌یک از دو کنترل lease fencing تضعیف یا حذف دائمی نمی‌شوند.
- CHECK همچنان وضعیت‌های خارج از فهرست مجاز را رد می‌کند.

## آزمون و اعمال

آزمون D1 یکپارچه، درج `needs_review`، رد وضعیت نامعتبر و وجود هر سه index و هر دو trigger fencing را بررسی می‌کند. آزمون محلی CI موفق شده است.

Migration شمارهٔ ۰۰۰۸ همچنین روی D1 اختصاصی `aicafebot-staging` اعمال و پس از آن وجود جدول جدید، هر دو trigger محافظ و ثبت migration در `d1_migrations` بررسی شده است. این عملیات فقط روی دیتابیس staging اختصاصی AICafeBot انجام شد؛ هیچ منبع متعلق به پروژه‌های دیگر تغییر نکرد.

این اعمال staging به‌معنای مجوز Production نیست. Production، webhook واقعی، Telegram token/secret و ارسال پیام همچنان خارج از محدوده‌اند.
