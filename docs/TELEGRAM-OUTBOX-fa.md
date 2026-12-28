# قرارداد Outbox تلگرام

## هدف و محدوده

این مرحله schema و عملیات ذخیره، claim و ثبت نتیجه ارسال را فراهم می‌کند. هنوز sender، Cron ارسال، handler دامنه‌ای، template renderer یا تماس با Telegram Bot API ساخته یا فعال نشده است.

## داده و حریم خصوصی

- هر ردیف فقط شناسه داخلی گیرنده، کلید template و reference داخلی داده دامنه‌ای را نگه می‌دارد.
- متن پیام، شماره chat تلگرام، توکن ربات، فایل، callback data و اطلاعات تماس در Outbox ذخیره نمی‌شوند.
- sender آینده باید recipient را از شناسه داخلی و با مجوز server-side resolve کند؛ template نیز باید از داده مجاز دامنه ساخته شود.
- log فقط شمارنده، وضعیت و کد خطای ثابت را ثبت می‌کند؛ payload یا شناسه lease هرگز log نمی‌شود.
- retention و پاک‌سازی referenceها باید همراه با سیاست نگهداری Notification/Domain تعیین شود؛ reference به‌صورت خودکار پاک نمی‌شود.

## وضعیت‌ها

- pending: آماده ارسال یا موعد retry رسیده است.
- sending: دارای lease؛ پس از انقضا هرگز خودکار دوباره ارسال نمی‌شود و باید به `unknown` منتقل شود.
- sent: پاسخ موفق قطعی Telegram ثبت شده است.
- failed: خطای قطعی غیرقابل retry؛ بازیابی فقط از مسیر مجاز و auditشده.
- unknown: نتیجه درخواست مبهم است؛ retry خودکار ممنوع است چون ممکن است پیام قبلاً تحویل شده باشد.

## قرارداد ارسال آینده

1. اثر دامنه‌ای، idempotency marker و رکورد Outbox باید در یک D1 batch اتمیک ثبت شوند.
2. D1 `db.batch([...])` در Worker binding، statementها را به‌ترتیب در یک SQLite transaction اجرا می‌کند و در صورت خطای SQL کل batch را rollback می‌کند.
3. شرطی که صفر ردیف را تغییر دهد به‌تنهایی batch را rollback نمی‌کند. بنابراین تمام statementهای اثر دامنه‌ای باید با شرط lease معتبر و نبود marker قبلی guard شوند؛ marker idempotency پس از آن‌ها درج شود و تکمیل inbox در همان batch با marker و lease جاری شرط شود. اگر نتیجه guard/marker غیرمنتظره بود، پردازشگر باید fail-closed بماند و اثر دامنه‌ای دیگری اجرا نکند.
4. تماس شبکه‌ای با Telegram خارج از transaction انجام می‌شود.
5. پاسخ موفق قطعی → sent؛ خطای قطعی موقت → pending با backoff؛ خطای قطعی دائمی → failed؛ timeout یا قطع ارتباطی که معلوم نیست Telegram پیام را پذیرفته یا نه → unknown.
6. Telegram Bot API برای ارسال پیام کلید idempotency عمومی تضمین‌شده ندارد؛ exactly-once قابل ادعا نیست. وضعیت unknown به رسیدگی/تطبیق کنترل‌شده نیاز دارد.

## پیاده‌سازی فعلی

- migration شماره ۴ جدول `telegram_outbox`، کلید idempotency یکتا و سه index برای موعد، lease و گیرنده را ایجاد می‌کند.
- `prepareOutboxMessage` فقط یک statement پارامتری برای قرارگرفتن در batch دامنه‌ای برمی‌گرداند؛ به‌تنهایی write اجرا نمی‌کند.
- `claimNextOutboxMessage` فقط پیام‌های `pending` موعدرسیده را با UPDATE شرطی و RETURNING lease می‌کند؛ lease منقضی‌شدهٔ `sending` هرگز دوباره claim نمی‌شود.
- `markExpiredOutboxMessageUnknown` پس از انقضای lease، نتیجهٔ ارسال را محافظه‌کارانه `unknown` می‌کند؛ چون ممکن است Telegram پیام را دریافت کرده باشد.
- عملیات sent/retry/unknown/failed فقط با lease token جاری و lease منقضی‌نشده مجازند.
- خطاهای مبهم به `unknown` می‌روند و از retry خودکار خارج می‌شوند.
- آزمون‌های واحد ماژول در CI اجرا می‌شوند.
- آزمون یکپارچه D1 محلی اکنون رقابت دو claim، fencing توکن قدیمی، تبدیل lease منقضی به `unknown` بدون ارسال مجدد، مسیر retry و موعد آن، و خارج‌ماندن وضعیت‌های unknown و failed از claim عادی را بررسی می‌کند. این آزمون‌ها از D1 محلی Vitest استفاده می‌کنند و به دیتابیس راه دور وصل نمی‌شوند.
- migration روی D1 اختصاصی `aicafebot-staging` اعمال و schema، سه index، migration ledger و صفر بودن ردیف‌های Outbox بررسی شده است. یک رکورد مصنوعی staging نیز مسیر pending → sending → unknown را گذرانده و سپس حذف شده است.

## محدودیت‌های باقی‌مانده

- هنوز processor ارسال، handlerهای دامنه‌ای، sender، Cron ارسال، سقف تلاش و مسیر بازبینی مدیر برای unknown/failed ساخته نشده‌اند.
- این ماژول به Worker متصل نیست و هیچ پیام واقعی ارسال نمی‌کند.
- آزمون D1 محلی هنوز جایگزین آزمون crash recovery و رفتار sender در برابر timeout واقعی Bot API نیست؛ recipient resolution و سیاست retention نیز باید تکمیل شوند.

## شروط پیش از فعال‌سازی sender

- رقابت دو claim هم‌زمان و fencing با token قدیمی.
- commit/rollback batch شامل domain write، marker و Outbox.
- crash قبل و بعد از commit دامنه‌ای.
- timeout مبهم Bot API و وضعیت unknown.
- backoff، سقف تلاش، خطای دائمی و replay مدیریتی.
- مجوز recipient resolution و عدم نشت chat ID، متن، فایل، token یا lease در log.
- retention و پاک‌سازی referenceها با سیاست notification/domain.
