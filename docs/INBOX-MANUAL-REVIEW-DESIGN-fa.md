# طراحی وضعیت رسیدگی مدیریتی برای Telegram Inbox

## هدف

Update ناشناخته یا Update شناخته‌شده‌ای که هنوز handler معتبر ندارد، نباید به‌عنوان پردازش موفق ثبت شود و نباید در چرخه retry خودکار بی‌نهایت بچرخد. این Update باید در صف مستقلی برای رسیدگی مدیر باقی بماند، درحالی‌که payload فقط تابع سیاست retention مصوب ۲۴ ساعته است.

## وضعیت‌های هدف

وضعیت‌های هدف جدول `telegram_update_inbox`:

- `received`: آماده claim یا در انتظار زمان retry.
- `processing`: در اختیار worker دارای lease معتبر.
- `completed`: اثر دامنه‌ای و marker idempotency با موفقیت در یک D1 batch ثبت شده‌اند.
- `failed`: خطای دائمی یا پایان retry؛ نیازمند رسیدگی عملیاتی، اما لزوماً نیازمند تصمیم محتوایی مدیر نیست.
- `needs_review`: Update ناشناخته، handler غایب یا موردی که تصمیم مدیر/سیاست محصول برای آن لازم است. این وضعیت نباید توسط claim عادی دوباره انتخاب شود.

## انتقال وضعیت‌ها

- `received -> processing`: فقط با claim اتمیک و lease.
- `processing -> received`: فقط با retry صریح و زمان آینده.
- `processing -> completed`: فقط از مسیر commit اتمیک و fencing فعلی.
- `processing -> failed`: خطای دائمی معتبر یا پایان retry، با lease معتبر.
- `processing -> needs_review`: فقط با lease معتبر و کد علت ثابت و غیرحساس.
- `needs_review -> received`: فقط با تصمیم مجاز مدیر، audit، و replay کنترل‌شده؛ claim عادی نباید این انتقال را خودکار انجام دهد.
- `needs_review -> failed`: فقط با تصمیم مدیر یا سیاست نگهداری مستند و audit شده.
- هیچ مسیر مستقیمی از `needs_review` به `completed` وجود ندارد؛ replay باید دوباره از مسیر عادی handler و commit اتمیک عبور کند.

## اطلاعات صف بررسی

برای هر مورد بررسی، فقط metadata حداقلی ذخیره شود:
- شناسه Update داخلی؛
- کد علت محدود مانند `unsupported_update` یا `handler_not_configured`؛
- زمان ورود به بررسی؛
- وضعیت رسیدگی؛
- شناسه مدیر تصمیم‌گیر؛
- زمان تصمیم؛
- نتیجه و دلیل کوتاه و غیرحساس؛
- شمارنده replay و آخرین زمان replay.

محتوای payload، متن پیام، فایل، token و شناسه‌های خصوصی تلگرام نباید در audit یا log کپی شوند. دسترسی به payload خام، اگر هنوز در بازه ۲۴ ساعته موجود باشد، فقط از مسیر مدیریتی مجاز و با audit انجام شود.

## ملاحظهٔ migration

جدول فعلی `telegram_update_inbox` دارای CHECK constraint محدود به چهار وضعیت است. افزودن `needs_review` صرفاً با UPDATE کد کافی نیست. Migration بعدی باید جدول را با حفظ تمام ستون‌ها، داده‌ها، کلید اصلی، indexها و triggerهای محافظ بازسازی کند و CHECK جدید را اعمال کند. قبل از migration باید فهرست کامل triggerها و indexهای فعلی استخراج شود؛ پس از migration نیز schema، triggerها، indexها و داده‌های قبلی با آزمون D1 بررسی شوند.

هیچ trigger مربوط به lease fencing یا atomic completion نباید حذف یا تضعیف شود. Migration باید روی D1 محلی و staging اختصاصی AICafeBot آزمایش شود؛ منابع سایر پروژه‌ها خارج از محدوده‌اند.

## تغییرات لازم در پردازشگر

- برای `unsupported_update` و `handler_not_configured` از عملیات مستقل `moveInboxUpdateToReview` استفاده شود؛ این تابع فقط با lease معتبر مجاز است و lease را پاک می‌کند.
- خطاهای JSON خراب و update_id نامنطبق در `failed` باقی بمانند، چون قابل replay امن نیستند مگر پس از اصلاح داده/تشخیص مدیر.
- runner عادی فقط `received` و leaseهای منقضی `processing` را claim کند؛ `needs_review` نباید claim شود.
- پردازشگر باید نتیجهٔ `needs_review` را از `failed` جدا برگرداند.
- مسیر replay مدیریتی باید مجوز server-side، idempotency، audit و کنترل نرخ داشته باشد.

## آزمون‌های پذیرش

1. Update ناشناخته با lease معتبر به `needs_review` منتقل شود و lease پاک شود.
2. Update بدون handler به `needs_review` منتقل شود.
3. token قدیمی یا lease منقضی نتواند وضعیت را تغییر دهد.
4. `needs_review` توسط claim عادی دوباره انتخاب نشود.
5. replay فقط با تصمیم مدیر و audit به `received` برگردد.
6. همه indexها و triggerهای fencing پس از migration حفظ شوند.
7. payload در مدت retention و مطابق سیاست ۲۴ ساعته مدیریت شود؛ پس از انقضا payload خالی شود ولی metadata لازم باقی بماند.
8. هیچ اثر دامنه‌ای یا processed marker برای موردی که فقط به بررسی منتقل شده ثبت نشود.

## محدودهٔ فعلی

این سند طراحی است. هنوز migration بازسازی جدول، عملیات انتقال به بررسی، ابزار مدیریتی، replay و handler واقعی `/start` پیاده‌سازی نشده‌اند. تا تکمیل و تست این موارد، زمان‌بند پردازش و webhook واقعی باید غیرفعال بمانند.
