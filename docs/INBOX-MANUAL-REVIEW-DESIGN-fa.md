# طراحی وضعیت رسیدگی مدیریتی برای Telegram Inbox

## هدف

Update ناشناخته یا Update شناخته‌شده‌ای که هنوز handler معتبر ندارد، نباید به‌عنوان پردازش موفق ثبت شود یا وارد retry خودکار شود. این Update به وضعیت `needs_review` منتقل می‌شود؛ payload فقط تابع سیاست retention مصوب ۲۴ ساعته است.

## وضعیت‌ها

- `received`: آماده claim یا در انتظار زمان retry.
- `processing`: در اختیار worker دارای lease معتبر.
- `completed`: اثر دامنه‌ای و marker idempotency با موفقیت در یک D1 batch ثبت شده‌اند.
- `failed`: خطای دائمی، دادهٔ بدساخت یا پایان retry.
- `needs_review`: Update ناشناخته یا Update فاقد handler؛ claim عادی نباید آن را انتخاب کند.

## انتقال وضعیت‌ها

- `received -> processing`: فقط با claim اتمیک و lease.
- `processing -> received`: فقط با retry صریح و زمان آینده.
- `processing -> completed`: فقط از مسیر commit اتمیک و fencing فعلی.
- `processing -> failed`: خطای دائمی معتبر یا پایان retry، با lease معتبر.
- `processing -> needs_review`: فقط با lease معتبر و کد علت ثابت و غیرحساس.
- `needs_review -> received`: فقط پس از پیاده‌سازی مسیر مدیریتی مجاز، audit و replay کنترل‌شده؛ این مسیر هنوز فعال نیست.
- هیچ مسیر مستقیمی از `needs_review` به `completed` وجود ندارد؛ replay باید دوباره از مسیر handler و commit اتمیک عبور کند.

## اطلاعات صف بررسی

در مرحلهٔ فعلی فقط وضعیت و کد علت محدود مانند `unsupported_update` یا `handler_not_configured` در Inbox ذخیره می‌شود. برای ابزار مدیریتی آینده، شناسهٔ مدیر تصمیم‌گیر، زمان تصمیم، نتیجه، دلیل غیرحساس و شمارندهٔ replay باید با audit ثبت شوند.

محتوای payload، متن پیام، فایل، token و شناسه‌های خصوصی تلگرام نباید در audit یا log کپی شوند. دسترسی به payload خام، اگر هنوز در بازهٔ ۲۴ ساعته موجود باشد، فقط از مسیر مدیریتی مجاز و با audit انجام شود.

## Migration و حفاظت

Migration شمارهٔ ۰۰۰۸ وضعیت `needs_review` را به CHECK constraint اضافه کرده است. جدول با حفظ ستون‌ها و داده‌ها بازسازی شده و indexها و triggerهای محافظ lease fencing و atomic completion دوباره ایجاد شده‌اند. این migration روی D1 محلی و staging اختصاصی AICafeBot آزموده و در staging اعمال شده است؛ منابع سایر پروژه‌ها خارج از محدوده‌اند.

## رفتار پردازشگر

- برای `unsupported_update` و `handler_not_configured` از `moveInboxUpdateToReview` استفاده می‌شود؛ این تابع فقط با lease معتبر مجاز است و lease را پاک می‌کند.
- JSON خراب، Update بدساخت و `update_id` نامنطبق به `failed` می‌روند.
- runner عادی `needs_review` را claim نمی‌کند.
- نتیجهٔ `needs_review` از `failed` جداست.
- مسیر مدیریتی replay، مشاهدهٔ payload و تصمیم نهایی هنوز پیاده‌سازی نشده است و نباید فرض شود که این موارد در دسترس‌اند.

## آزمون‌های پذیرش

1. Update ناشناخته با lease معتبر به `needs_review` منتقل شود و lease پاک شود.
2. Update بدون handler به `needs_review` منتقل شود.
3. token قدیمی یا lease منقضی نتواند وضعیت را تغییر دهد.
4. `needs_review` توسط claim عادی دوباره انتخاب نشود.
5. indexها و triggerهای fencing پس از migration حفظ شوند.
6. payload پس از ۲۴ ساعت پاک شود ولی metadata لازم باقی بماند.
7. موردی که فقط به بررسی منتقل شده، اثر دامنه‌ای یا processed marker نداشته باشد.

## محدودهٔ فعلی

وضعیت `needs_review`، migration شمارهٔ ۰۰۰۸ و انتقال امن با lease پیاده‌سازی و آزموده شده‌اند. ابزار مدیریتی، replay کنترل‌شده و handler واقعی `/start` هنوز پیاده‌سازی نشده‌اند. تا تکمیل handlerها و آزمون‌های آن‌ها، زمان‌بند پردازش و webhook واقعی باید غیرفعال بمانند.
