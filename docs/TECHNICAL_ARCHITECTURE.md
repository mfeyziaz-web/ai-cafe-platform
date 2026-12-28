# AICafeBot — معماری فنی و مدل داده MVP

- نسخه: 0.1 (طرح اولیه قابل بازبینی)
- تاریخ: 2026-12-28
- وضعیت: طراحی؛ هیچ منبع Cloudflare ایجاد یا تغییر داده نشده است.
- سند محصول مرجع: [MVP_SPEC.md](./MVP_SPEC.md)

## 1. هدف و اصول معماری

این سند مشخص می‌کند قابلیت‌های سند MVP چگونه روی زیرساخت موجود Telegram و Cloudflare پیاده شوند. هدف، کمترین معماری قابل اتکا برای عرضه آزمایشی است؛ نه استفاده از همه محصولات Cloudflare.

اصول:
1. حفظ Worker فعلی aicafebot و توسعه تدریجی آن؛ بازنویسی کامل بدون ضرورت ممنوع.
2. یک D1 اختصاصی AICafeBot برای داده‌های رابطه‌ای؛ دیتابیس‌های سایر پروژه‌ها مطلقاً خارج از محدوده‌اند.
3. فایل‌های حجیم تا حد امکان در آرشیو خصوصی تلگرام؛ در D1 فقط شناسه فایل، فراداده و مجوز دسترسی.
4. تمام عملیات مالی، قراردادی و مدیریتی دارای سابقه رویداد و قابل ممیزی.
5. هر درخواست تلگرام و هر عملیات تکرارپذیر باید در برابر اجرای دوباره ایمن باشد.
6. اجرای کارهای زمان‌بر و اعلان‌ها نباید باعث از دست رفتن پاسخ webhook شود.
7. ابتدا قابلیت‌های پایه با محصولات موجود؛ افزودن سرویس پولی یا محصول جدید فقط پس از بررسی هزینه و تأیید صریح.
8. امنیت و محرمانگی در لایه داده و مجوزها اعمال شوند، نه فقط با پنهان‌کردن دکمه‌ها در رابط.
9. تغییرات دیتابیس فقط با migration نسخه‌بندی‌شده و قابل بازبینی.
10. طراحی باید امکان تغییر مسیر ذخیره فایل و روند مالی را در نسخه‌های بعدی بدهد.

## 2. تصویر کلان اجزا

جریان منطقی:

کاربر تلگرام ← Telegram Bot API ← HTTPS Webhook در Worker aicafebot
Worker → اعتبارسنجی درخواست و احراز هویت → لایه کاربرد و سرویس‌های دامنه
سرویس‌های دامنه ↔ D1 اختصاصی AICafeBot
سرویس‌های دامنه → جدول Outbox → پردازشگر زمان‌بندی‌شده → Telegram Bot API
Worker ↔ کانال خصوصی آرشیو فایل تلگرام

این نمودار معماری منطقی است. آرشیو تلگرام باید یک کانال خصوصی تحت کنترل مالک پروژه باشد که ربات مجوز لازم برای ارسال و دریافت شناسه پیام‌ها را دارد. راه‌اندازی یا تغییر کانال واقعی هنوز انجام نشده است.

### اجزای نسخه اول

| جزء | مسئولیت | تصمیم |
|---|---|---|
| Telegram Bot API | رابط کاربری، دریافت پیام‌ها و فایل‌ها، ارسال اعلان | موجود |
| Cloudflare Worker | webhook، اعتبارسنجی، اجرای منطق برنامه و پاسخ سریع | Worker موجود توسعه می‌یابد |
| D1 اختصاصی | کاربران، پروژه‌ها، پیشنهادها، قراردادها، پیام‌ها، سوابق مالی و وضعیت‌ها | ایجاد فقط پس از تصویب migration و تأیید محدوده |
| آرشیو خصوصی Telegram | نگهداری فایل‌های پروژه و مدارک هویتی در کانال‌های خصوصیِ جداگانه | تصمیم مصوب: استفاده از Telegram؛ مدارک هویتی فقط در آرشیو هویتی مجزا با دسترسی محدود مدیران مجاز |
| Cron Trigger | انقضای پیشنهادها، بستن تیکت‌های بی‌پاسخ، پردازش کارهای معوق و کنترل‌های دوره‌ای | پس از بررسی هزینه/سهمیه |
| GitHub | منبع کد، مستندات، migrationها و تست‌ها | مخزن موجود |

### اجزای عمداً خارج از نسخه اول

- KV: داده‌های اصلی نیازمند رابطه و تراکنش‌اند؛ فعلاً D1 مناسب‌تر است.
- R2: تا زمانی که محدودیت عملی Telegram Archive یا نیاز پشتیبان‌گیری با راه‌حل کم‌هزینه و امن حل نشده، به‌صورت پیش‌فرض اضافه نمی‌شود. اگر لازم شد، فقط برای فایل‌های غیرهویتی با مجوز و هزینه بررسی‌شده.
- Queues: در نسخه اولیه جدول outbox و پردازش زمان‌بندی‌شده کافی است. در صورت افزایش حجم یا نیاز به صف مستقل، بعداً اضافه شود.
- Durable Objects: در MVP نیاز قطعی به هماهنگی stateful با مقیاس بالا دیده نشده است.
- Workers AI / Vectorize: تطبیق پروژه در MVP قواعدی و بدون AI است.
- پنل وب: در MVP وجود ندارد.

## 3. مرزهای امنیتی و طبقه‌بندی داده

### 3.1 طبقه‌بندی

| سطح | نمونه | محل پیشنهادی | دسترسی |
|---|---|---|---|
| عمومی | خلاصه پالایش‌شده پروژه، پروفایل عمومی، نمونه‌کار منتشرشده | D1 و پیام کانال عمومی | همه کاربران مجاز |
| خصوصی پروژه | پیام‌ها، فایل‌ها، پیشنهادها، قرارداد و اصلاحیه | D1 + آرشیو خصوصی تلگرام | طرفین همان پروژه و مدیر مجاز |
| هویتی بسیار حساس | تصویر مدرک و اطلاعات احراز هویت | آرشیو خصوصی جداگانه تلگرام؛ حذف بلندمدت تضمین نمی‌شود | فقط مدیر اصلی/بازبین هویتِ مجاز |
| مالی حساس | مبلغ قرارداد، رسید پرداخت، کمیسیون، نتیجه بررسی | D1 + آرشیو خصوصی رسیدها | طرفین مرتبط و مدیر مجاز، طبق نقش |
| امنیتی | رخداد ورود، محدودیت، اقدام مدیر | D1 | مدیر اصلی؛ دسترسی محدود |
| اسرار سامانه | BOT_TOKEN و secretهای دیگر | Worker Secrets | فقط runtime مجاز؛ هرگز در D1، Git یا log |

### 3.2 قواعد مهم

- نام واقعی، شماره تلفن، شناسه مدرک و محتوای رسید نباید در اعلان کانال عمومی یا متن log درج شوند.
- برای هر فایل خصوصی، رکورد مالکیت و ارتباط پروژه/گفت‌وگو ثبت می‌شود. قبل از تحویل فایل یا ارجاع به آن، مجوز کاربر بررسی می‌شود.
- Telegram file_id به‌تنهایی مجوز دسترسی نیست؛ آن فقط شناسه فایل در API تلگرام است. کنترل مجوز باید در Worker انجام شود.
- پیام آرشیو خصوصی نباید با لینک عمومی یا شناسه قابل حدس در اختیار کاربر قرار گیرد.
- مدارک هویتی بنا به تصمیم صریح مالک محصول در زیرساخت تلگرام ذخیره می‌شوند، اما باید در یک کانال خصوصی مستقل از آرشیو فایل‌های پروژه/نمونه‌کار نگهداری شوند؛ اختلاط این دو آرشیو ممنوع است.
- دسترسی آرشیو هویتی فقط به مدیر اصلی و بازبین هویتِ دارای مجوز محدود می‌شود. پیش از هر مشاهده/بازیابی، Worker باید نقش و مجوز مدیر را در سمت سرور بررسی کند؛ شناسه پیام یا file_id به‌تنهایی مجوز نیست. فایل مدرک هرگز به کانال عمومی، لینک عمومی یا کاربر غیرمجاز forward نمی‌شود.
- مالک محصول آگاهانه پذیرفته است که حذف دائمی و قابل‌تضمین مدارک از زیرساخت تلگرام ممکن نباشد. حذف پیام فقط در محدوده مجاز Bot API و تا جایی که تلگرام اجازه دهد انجام می‌شود؛ حذف از چت/کانال، حذف همه نسخه‌های احتمالی، cacheها یا backupهای سمت تلگرام را تضمین نمی‌کند. این محدودیت باید پیش از دریافت مدرک به کاربر اعلام شود.
- آرشیو خصوصی تلگرام برای فایل‌های پروژه، پیوست‌های گفتگو، خروجی‌های تحویلی و نمونه‌کارها نیز استفاده می‌شود؛ این فایل‌ها در آرشیوی جدا از مدارک هویتی نگهداری می‌شوند. فایل فقط پس از کنترل نوع/اندازه و مجوز فرستنده به آرشیو مناسب ارسال می‌شود؛ شناسه پیام/فایل و metadata حداقلی در D1 ثبت می‌شود.
- Telegram Bot API یک کانال ذخیره‌سازی ابری تحت مدیریت تلگرام است، نه فضای end-to-end encrypted یا مخزن تحت کنترل کامل AICafeBot. بنابراین دریافت مدارک هویتی فقط پس از فعال‌شدن کنترل دسترسی مدیران، محدودسازی log، اطلاع‌رسانی شفاف به متقاضی و آزمون مسیر خصوصی مجاز است. تا آن زمان دریافت واقعی مدارک غیرفعال می‌ماند.
- فایل‌های آرشیوی با لینک عمومی یا forward عمومی تحویل داده نمی‌شوند. Worker باید پیش از هر دریافت/ارسال، مالکیت و مجوز دسترسی را بررسی کند و فایل را از مسیر ربات به کاربر مجاز برساند.
- حذف فایل پروژه باید هم رکورد/ارجاع D1 را باطل کند و هم پیام آرشیوی را در صورت امکان از طریق Bot API حذف کند. محدودیت زمانی/نوعی حذف تلگرام باید در UI و سیاست نگهداری صریح باشد؛ حذف قطعی پس از مهلت مجاز API تضمین نشود.
- BOT_TOKEN و شناسه کانال آرشیو فقط در تنظیمات امن runtime نگهداری می‌شوند؛ هیچ‌کدام در D1، Git یا log قرار نمی‌گیرند.
- توکن ربات، شناسه‌های محرمانه و محتوای حساس نباید در URL query، exception، stack trace یا log چاپ شوند.
- در log فقط شناسه‌های داخلی تصادفی/غیرحساس و کد رخداد ثبت شود.
- مقدار redact_query_string=false مشاهده‌شده در تنظیمات فعلی Worker باید پیش از استفاده از داده واقعی بازبینی و در صورت امکان به حالت امن تغییر کند؛ تغییر هنوز انجام نشده است.

## 4. طراحی دریافت و پاسخ Telegram Webhook

### 4.1 مسیر ورودی

1. تلگرام update را به URL webhook ارسال می‌کند.
2. Worker درخواست HTTPS را دریافت می‌کند.
3. صحت درخواست با سازوکار secret webhook path/header متناسب با پیکربندی Telegram بررسی می‌شود؛ مقدار secret در log ثبت نمی‌شود.
4. بدنه JSON با محدودیت اندازه و اعتبارسنجی schema خوانده می‌شود.
5. شناسه update از Telegram استخراج می‌شود.
6. در تراکنش D1، update با شناسه یکتا ثبت می‌شود. اگر قبلاً پردازش شده یا در حال پردازش باشد، اجرای تکراری اثر تجاری دوباره ایجاد نمی‌کند.
7. Worker پاسخ سریع موفق به webhook می‌دهد و کارهای قابل‌تعویق را در outbox ثبت می‌کند.
8. پردازشگر برنامه، update را به handler دامنه‌ای مناسب می‌فرستد.
9. پیام خروجی در outbox ثبت و سپس به Telegram ارسال می‌شود.
10. نتیجه ارسال، message_id، وضعیت و خطاهای قابل بازیابی ثبت می‌شوند.

### 4.2 جلوگیری از تکرار

- telegram_update_id در جدول inbound_updates یکتا است.
- هر عملیات حساس یک idempotency_key داخلی دارد.
- ارسال پیام/فایل از طریق outbox انجام می‌شود؛ قبل از ارسال، وضعیت و کلید تکرار بررسی می‌شوند.
- اگر نتیجه درخواست Telegram نامعلوم باشد، retry کورکورانه ممنوع است؛ ابتدا با وضعیت ثبت‌شده و امکان تشخیص پیام تکراری تصمیم گرفته می‌شود.
- خطای retry_after تلگرام به زمان اجرای بعدی تبدیل می‌شود.
- خطاهای دائمی به حالت dead-letter داخلی می‌روند تا مدیر بتواند آن‌ها را بررسی کند.
- payloadهای ورودی خام فقط در صورت نیاز عملیاتی و با حداقل‌سازی داده نگهداری می‌شوند؛ حذف/پاک‌سازی طبق سیاست نگهداری.

### 4.3 زمان پاسخ webhook

Webhook باید سریع پاسخ دهد. کارهای سنگین مثل ارسال چند اعلان، پردازش دسته‌ای، انقضای پیشنهادها و پاک‌سازی نباید پاسخ ورودی را معطل کنند. برای نسخه اول می‌توان عملیات سبک را مستقیم و بقیه را از outbox پردازش کرد.

## 5. معماری نرم‌افزار Worker

پیشنهاد ساختار ماژولار TypeScript:

- src/index.ts: ورود webhook و router سطح بالا
- src/config/env.ts: بررسی binding و secretهای الزامی
- src/telegram/: Telegram Bot API client، webhook، keyboards و قالب پیام‌ها
- src/auth/: هویت، مجوزها و حفاظت عملیات مدیریتی
- src/domain/: users، verification، profiles، projects، proposals، conversations، files، contracts، milestones، payments، commissions، reviews، notifications، support و moderation
- src/repositories/: دسترسی پارامتری به D1
- src/jobs/: outbox، زمان‌بندی، انقضای پیشنهاد و تیکت
- src/security/: ممیزی، محدودیت نرخ و پالایش داده حساس
- src/shared/: خطاها، شناسه‌ها و زمان
- migrations/: فایل‌های SQL نسخه‌بندی‌شده
- tests/: تست‌های واحد، یکپارچه و fixtureها

این ساختار پیشنهادی است؛ قبل از پیاده‌سازی باید کد واقعی Worker فعلی بررسی شود تا فایل‌ها و منطق سالم موجود حفظ شوند.

### قواعد کدنویسی

- همه queryها پارامتری باشند؛ الحاق ورودی کاربر به SQL ممنوع.
- منطق کسب‌وکار در handler تلگرام پراکنده نشود؛ در سرویس‌های دامنه‌ای متمرکز باشد.
- مجوز در لایه سرویس/repository کنترل شود؛ صرفاً پنهان‌کردن دکمه کافی نیست.
- زمان‌ها در DB به UTC ذخیره شوند؛ نمایش به کاربر با timezone مناسب انجام شود.
- پول به‌صورت عدد صحیح در کوچک‌ترین واحد پولی توافق‌شده ذخیره شود؛ از floating point استفاده نشود. واحد MVP در تنظیمات سامانه ثبت و در هر رکورد مشخص شود.
- شناسه‌های داخلی تصادفی و غیرقابل حدس باشند؛ Telegram user ID فقط در محدوده خصوصی identity نگهداری شود.
- حذف منطقی فقط در جاهایی استفاده شود که برای چرخه عمر لازم است؛ سوابق مالی و ممیزی بازنویسی/حذف نمی‌شوند.
- هر تغییر وضعیت از طریق تابع دامنه‌ای معتبر و با بررسی وضعیت قبلی انجام شود.

## 6. مدل داده — موجودیت‌ها

تمام جداول در یک D1 اختصاصی AICafeBot قرار می‌گیرند. نام‌ها به انگلیسی و snake_case هستند. تعریف دقیق نوع ستون، CHECK و FK در migration نهایی نوشته خواهد شد.

### 6.1 هویت و احراز

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| users | id, telegram_user_id, username, display_name, status, created_at, updated_at | هویت حساب |
| user_contacts | id, user_id, phone_ciphertext, phone_verified_at | شماره تماس تأییدشده؛ مقدار رمزگذاری‌شده یا حفاظت‌شده |
| user_roles | user_id, role, enabled_at | نقش‌های employer و specialist؛ کاربر هر دو را می‌تواند داشته باشد |
| identity_verifications | id, user_id, status, submitted_at, reviewed_at, reviewer_user_id, archive_message_id, archive_chat_ref | وضعیت بررسی مدارک و ارجاع به آرشیو خصوصی |
| verification_events | id, verification_id, actor_user_id, event_type, reason_code, created_at | تاریخچه بررسی |
| account_suspensions | id, user_id, status, reason, started_at, ended_at, admin_user_id | تعلیق و رفع تعلیق |
| admin_security_events | id, admin_user_id, event_type, occurred_at, metadata_redacted | رویدادهای امنیتی مدیر |
| user_deletion_requests | id, user_id, status, requested_at, reviewed_at, completed_at, resolution_code | گردش حذف حساب |

مدرک خام، شماره ملی یا تصویر مدرک در این جدول‌ها ذخیره نمی‌شود؛ فقط ارجاع به آرشیو مجاز و فراداده حداقلی.

### 6.2 پروفایل و ظرفیت

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| employer_profiles | user_id, public_name, avatar_file_id, bio | پروفایل کارفرما |
| specialist_profiles | user_id, public_name, avatar_file_id, bio, capacity_status, max_active_projects, free_capacity_percent | پروفایل متخصص و ظرفیت |
| categories | id, parent_id, slug, name, is_active, sort_order | دسته و زیرشاخه |
| skills | id, slug, name, is_active | مهارت |
| specialist_categories | specialist_user_id, category_id | دسته‌های متخصص |
| specialist_skills | specialist_user_id, skill_id | مهارت‌های متخصص |
| portfolio_items | id, specialist_user_id, title, description, visibility_status, moderation_status, created_at | نمونه‌کار |
| portfolio_files | id, portfolio_item_id, file_id | فایل‌های نمونه‌کار |
| favorites | employer_user_id, specialist_user_id, created_at | علاقه‌مندی خصوصی |
| favorite_capacity_alerts | employer_user_id, specialist_user_id, enabled, last_notified_status, last_notified_at | اعلان ظرفیت متخصص موردعلاقه |

### 6.3 پروژه و پیشنهاد

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| projects | id, employer_user_id, title, category_id, description, expected_deliverables, budget_type, budget_fixed, budget_min, budget_max, currency, due_at, status, visibility_status, proposals_paused, created_at, published_at, completed_at | اطلاعات پروژه و وضعیت |
| project_files | id, project_id, uploaded_by_user_id, file_id, file_purpose, created_at | فایل‌های مرجع و پروژه |
| project_events | id, project_id, actor_user_id, event_type, old_value_json, new_value_json, created_at | رویدادها و تاریخچه |
| project_change_flags | project_id, employer_user_id, has_unseen_important_change, last_important_change_at | نشان جدید/به‌روزرسانی‌شده برای کارفرما |
| proposals | id, project_id, specialist_user_id, status, price_amount, currency, estimated_duration, method_text, deliverables_text, valid_until, selected_at, withdrawn_at, created_at, updated_at | پیشنهاد متخصص |
| proposal_versions | id, proposal_id, version_no, content_json, changed_at, changed_by_user_id | نسخه‌های پیشنهاد |
| proposal_negotiations | id, proposal_id, requested_by_user_id, change_type, request_json, response_status, created_at, responded_at | درخواست اصلاح و پاسخ |
| specialist_notification_preferences | specialist_user_id, category_enabled_json, daily_limit, weekly_limit, delivery_mode, quiet_mode, min_budget, max_budget, budget_filter_enabled | تنظیمات اعلان متخصص |
| project_notification_deliveries | id, project_id, specialist_user_id, channel, status, attempt_count, sent_at, last_error_code | جلوگیری از اعلان تکراری و ثبت ارسال |

قواعد یکتا:
- در هر پروژه برای هر متخصص حداکثر یک پیشنهاد اصلی فعال وجود داشته باشد؛ پیشنهادهای جدید/نسخه‌ها با مدل نسخه‌بندی مدیریت شوند.
- ترکیب project_id + specialist_user_id + channel برای جلوگیری از اعلان تکراری دارای کلید یکتا یا قاعده dedupe باشد.
- پیشنهادها با queryهای مجاز فقط به کارفرمای صاحب پروژه و متخصص صاحب همان پیشنهاد قابل مشاهده باشند.

### 6.4 گفت‌وگو و فایل

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| conversations | id, project_id, employer_user_id, specialist_user_id, status, reopened_by_admin_until, created_at, closed_at | گفت‌وگوی مستقل هر زوج در پروژه |
| conversation_messages | id, conversation_id, sender_user_id, message_type, body_text, moderation_status, telegram_message_id, created_at, edited_at | پیام |
| files | id, owner_user_id, storage_provider, archive_chat_id_ref, archive_message_id, telegram_file_id, file_unique_id, file_name, mime_type, size_bytes, checksum, sensitivity, created_at | فراداده و ارجاع فایل |
| message_files | message_id, file_id | فایل‌های پیام |
| file_access_events | id, file_id, actor_user_id, action, occurred_at | ممیزی دسترسی حساس |
| content_reports | id, reporter_user_id, target_type, target_id, reason_code, status, created_at | گزارش پیام/فایل |
| moderation_actions | id, report_id, target_type, target_id, action, reason, admin_user_id, created_at | مخفی‌سازی یا تصمیم مدیر |
| moderation_appeals | id, moderation_action_id, appellant_user_id, status, submitted_at, decided_at, decision_reason | اعتراض ۷روزه |

فایل‌ها در D1 فقط فراداده و ارجاع دارند. برای فایل تلگرام، شناسه پیام آرشیو خصوصی و file_id در محدوده دسترسی داخلی ذخیره می‌شود. دانلود یا ارسال مجدد به کاربر فقط پس از بررسی دسترسی انجام می‌شود.

### 6.5 قرارداد، اجرا و اصلاحیه

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| contracts | id, project_id, proposal_id, version_no, status, content_snapshot, amount, currency, commission_rate_bps, commission_amount, created_at, finalized_at | نسخه قرارداد و snapshot متن |
| contract_acceptances | id, contract_id, contract_version, user_id, accepted_at, telegram_update_id, acceptance_method, evidence_metadata | تأیید جداگانه هر طرف |
| contract_amendments | id, contract_id, amendment_no, content_snapshot, status, created_at, finalized_at | اصلاحیه |
| amendment_acceptances | id, amendment_id, user_id, accepted_at, telegram_update_id | تأیید اصلاحیه |
| project_milestones | id, project_id, title, description, due_at, amount, acceptance_criteria, revision_limit, status, sort_order | مراحل پروژه |
| milestone_subtasks | id, milestone_id, title, description, assignee_user_id, due_at, priority, status | زیر‌وظایف |
| milestone_deliverables | id, milestone_id, submitted_by_user_id, file_id, version_no, status, submitted_at | خروجی‌های مرحله |
| progress_reports | id, project_id, specialist_user_id, progress_percent, remaining_work, blockers, notes, created_at | گزارش پیشرفت |
| change_requests | id, project_id, requested_by_user_id, change_type, details_json, status, created_at | درخواست اصلاح/تغییر |
| dispute_cases | id, project_id, opened_by_user_id, status, reason, created_at, resolved_at | پرونده اختلاف |

متن قرارداد و اصلاحیه باید به‌صورت snapshot غیرقابل تغییر پس از نهایی‌شدن نگهداری شود. نسخه جدید رکورد جدید می‌سازد؛ بازنویسی نسخه قبلی ممنوع است.

### 6.6 پرداخت، کمیسیون و دفتر مالی

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| payment_receipts | id, project_id, contract_id, payer_user_id, payee_user_id, amount, currency, file_id, status, submitted_at, reviewed_by_user_id, reviewed_at | رسید پرداخت مستقیم پروژه |
| payment_confirmations | id, receipt_id, specialist_user_id, confirmed_at, status, note_code | تأیید دریافت توسط متخصص |
| commission_obligations | id, contract_id, specialist_user_id, rate_bps, amount, currency, status, created_at | بدهی کمیسیون |
| commission_receipts | id, obligation_id, file_id, submitted_at, status, reviewed_by_user_id, reviewed_at | رسید کمیسیون |
| ledger_accounts | id, code, name, currency | حساب‌های دفتر مالی |
| ledger_transactions | id, transaction_type, reference_type, reference_id, idempotency_key, status, created_at, created_by_user_id | سند مالی |
| ledger_entries | id, transaction_id, account_id, debit_amount, credit_amount, currency | سطرهای دفتر مالی |
| ledger_adjustments | id, original_transaction_id, adjustment_transaction_id, reason, approved_by_user_id, created_at | اصلاح با سند جدید |
| admin_finance_actions | id, admin_user_id, action_type, reference_id, reason_code, created_at | ممیزی عملیات مالی |

نکات:
- پرداخت پروژه فقط بین کارفرما و متخصص رخ می‌دهد؛ دفتر مالی پلتفرم باید این پرداخت را به‌عنوان وضعیت/مدرک ثبت کند، نه وجه تحت تصرف پلتفرم.
- کمیسیون درآمد پلتفرم است و جداگانه ثبت می‌شود.
- ledger_entries بعد از ثبت نباید ویرایش یا حذف شوند.
- هر اصلاح مالی با تراکنش جبرانی/اصلاحی جدید انجام می‌شود.
- مبلغ‌ها integer و با currency صریح هستند؛ نرخ کمیسیون به‌صورت basis points یا عدد صحیح دقیق ذخیره شود، نه float.
- هر سند مالی باید idempotency_key یکتا داشته باشد.

### 6.7 اعلان، پشتیبانی، مدیر و ممیزی

| جدول | فیلدهای کلیدی | کاربرد |
|---|---|---|
| notifications | id, user_id, category, title, body, urgency, related_type, related_id, read_at, created_at | مرکز اعلان |
| notification_outbox | id, dedupe_key, user_id, payload_json, status, attempts, next_attempt_at, sent_at, last_error_code | ارسال قابل retry |
| inbound_updates | telegram_update_id, received_at, processing_status, processed_at, error_code | جلوگیری از پردازش update تکراری |
| outbox_jobs | id, job_type, dedupe_key, payload_json, status, attempts, run_after, locked_at, completed_at | کارهای معوق |
| support_tickets | id, user_id, subject, status, assigned_admin_user_id, last_admin_reply_at, auto_close_at, created_at, closed_at | تیکت |
| support_messages | id, ticket_id, sender_user_id, body_text, file_id, created_at | پیام تیکت |
| admin_audit_log | id, admin_user_id, action, target_type, target_id, reason_code, metadata_redacted, created_at | ثبت عملیات مدیر |
| system_settings | key, value_json, updated_by_user_id, updated_at | تنظیمات غیرمحرمانه سامانه |
| scheduled_job_runs | id, job_name, started_at, finished_at, status, result_summary | نتیجه کارهای زمان‌بندی‌شده |

## 7. وضعیت‌ها و انتقال‌های مجاز

وضعیت‌ها باید در کد به‌صورت enum ثابت تعریف شوند و انتقال فقط از مسیر سرویس دامنه‌ای انجام شود.

### پروژه
draft → pending_review (در صورت نیاز) → published → paused / hidden → published → completed
مسیرهای جداگانه برای cancelled و rejected وجود دارد. completed با شکایت بعدی به حالت فعال برنمی‌گردد؛ پرونده dispute مستقل باز می‌شود.

### پیشنهاد
draft → submitted → selected / rejected / withdrawn / expired
درخواست مذاکره و نسخه جدید باید تاریخچه جدا داشته باشند. انتخاب پیشنهاد به‌تنهایی قرارداد فعال نمی‌سازد.

### قرارداد
draft → awaiting_employer_acceptance / awaiting_specialist_acceptance → active
هر دو تأیید باید برای همان contract_version باشند. اگر نسخه تغییر کند، تأییدهای نسخه قبلی برای نسخه جدید معتبر نیستند.
فسخ/لغو پس از شروع فقط مطابق قرارداد و با ثبت دلیل و رویداد.

### پرداخت پروژه
receipt_submitted → admin_approved / admin_rejected → specialist_confirmed
عدم تأیید متخصص مانع تحویل است. رسید تکراری با کلید idempotency یا fingerprint بررسی می‌شود.

### کمیسیون
due → receipt_submitted → admin_approved / admin_rejected → settled
تحویل تا تأیید کمیسیون مجاز نیست.

### تحویل
awaiting_payment_and_commission → ready_for_final_delivery → delivered → completed
دروازه تحویل فقط وقتی باز می‌شود که پرداخت کارفرما توسط مدیر تأیید و توسط متخصص دریافت آن تأیید شده باشد و کمیسیون نیز توسط مدیر تأیید شده باشد.

### تعلیق و گفت‌وگو
تعلیق حساب، وضعیت پروژه/قرارداد را خودکار تغییر نمی‌دهد. وضعیت گفت‌وگو جداگانه بسته می‌شود. بازگشایی موقت با زمان انقضا و ثبت رویداد مدیریتی انجام می‌شود.

## 8. تراکنش‌ها و یکپارچگی داده

- تغییر وضعیت‌های حساس و درج رویداد متناظر باید در یک تراکنش D1 انجام شوند.
- ثبت انتخاب متخصص باید با کنترل اتمیک انجام شود تا یک پروژه دو متخصص منتخب فعال نداشته باشد.
- ثبت دو تأیید قرارداد باید بر اساس نسخه ثابت قرارداد کنترل شود.
- بازشدن دروازه تحویل باید از روی وضعیت رکوردهای مالی و تأیید متخصص محاسبه شود، نه یک پرچم قابل دستکاری مستقل.
- کلیدهای خارجی و unique constraints برای جلوگیری از رکوردهای یتیم و تکراری اعمال شوند.
- در retry تراکنش‌ها، idempotency بررسی شود؛ retry درخواست نوشتن بدون کلید یکتا ممنوع.
- برای خواندن پس از نوشتن در مسیر حساس، از سازوکار session/bookmark یا الگوی سازگار با تضمین‌های D1 استفاده شود؛ رفتار read replication باید پیش از فعال‌سازی بررسی شود.
- عملیات چندمرحله‌ای بیرون از تراکنش با state machine و outbox پیاده شوند؛ تراکنش D1 برای فراخوانی شبکه‌ای Telegram باز نگه داشته نشود.

## 9. فایل‌ها و آرشیو تلگرام

### الگوی پیشنهادی

1. کاربر فایل را به ربات ارسال می‌کند.
2. Worker نوع فایل، اندازه، دسته‌بندی حساسیت و مجوز ارسال‌کننده را بررسی می‌کند.
3. فایل غیرهویتی به آرشیو خصوصی پروژه و مدرک هویتی فقط به آرشیو خصوصی هویتیِ جداگانه منتقل/ثبت می‌شود.
4. شناسه پیام آرشیو، chat reference، Telegram file_id و حداقل فراداده لازم در D1 ذخیره می‌شود؛ محتوای فایل در D1 قرار نمی‌گیرد.
5. فایل به پرونده مربوط متصل می‌شود؛ مدارک هویتی فقط به رکورد احراز هویت متصل می‌شوند و در پروفایل/پروژه قابل نمایش نیستند.
6. هنگام مشاهده یا دریافت فایل، مجوز مالکیت/نقش/پروژه بررسی می‌شود.
7. Worker فایل را از مسیر تلگرام به کاربر مجاز ارائه می‌کند؛ لینک عمومی دائمی ساخته نمی‌شود.

### جداسازی آرشیو
- آرشیو مدارک هویتی از فایل‌های پروژه و نمونه‌کار جدا باشد.
- فایل نمونه‌کار عمومی فقط پس از انتخاب انتشار توسط متخصص و عبور از بررسی اولیه نمایش داده شود.
- فایل‌های پروژه خصوصی‌اند و فقط طرفین همان پروژه و مدیر مجاز دسترسی دارند.
- فایل گزارش‌شده یا مخفی‌شده از سوابق حذف نمی‌شود؛ وضعیت نمایش و دسترسی تغییر می‌کند.

### محدودیت‌ها و آزمون‌های لازم
پیش از پیاده‌سازی باید محدودیت فعلی اندازه فایل، متدهای ارسال/دریافت، رفتار file_id و file_unique_id، دسترسی ربات به کانال خصوصی و بازیابی فایل در شرایط تغییر پیام/کانال از مستندات رسمی Telegram بررسی و با یک آزمون کوچک تأیید شوند. تا آن زمان نباید تضمین کرد که همه فایل‌ها یا حجم‌های نامحدود قابل ذخیره‌اند.

## 10. زمان‌بندی و کارهای پس‌زمینه

Cron Trigger می‌تواند در دوره‌های منظم این کارها را اجرا کند:
- انقضای پیشنهادهای رسیده به valid_until.
- بستن تیکت‌هایی که ۷ روز از پاسخ مدیر گذشته و کاربر واکنشی نداشته است.
- پردازش notification_outbox و outbox_jobs.
- retry اعلان‌های دارای خطای موقت با رعایت retry_after.
- پایان خودکار بازگشایی موقت گفت‌وگو.
- کنترل سازگاری وضعیت‌ها و یافتن رکوردهای گیرکرده.
- پاک‌سازی داده‌های موقت پس از پایان دوره نگهداری مجاز.

هر job باید قابل اجرای مجدد باشد، lease/lock زمان‌دار داشته باشد و با dedupe key از اجرای دوباره اثرگذار جلوگیری کند. شکست یک job نباید کل jobهای دیگر را متوقف کند.

## 11. امنیت کاربردی

### احراز و مجوز
- telegram_user_id به user_id داخلی نگاشت می‌شود.
- هیچ ورودی callback یا chat id به‌تنهایی اثبات مالکیت پروژه نیست.
- برای هر عملیات، نقش، مالکیت پروژه، رابطه متخصص با پیشنهاد و وضعیت حساب بررسی شود.
- مدیر اصلی با allowlist داخلی و تأیید دومرحله‌ای محافظت شود؛ روش دقیق MFA و recovery پیش از راه‌اندازی نهایی تعیین شود.
- callback_data کوتاه، opaque و غیرقابل اعتماد فرض شود؛ اطلاعات حساس در آن قرار نگیرد.

### حفاظت از ورودی
- اندازه و schema update بررسی شود.
- ورودی متن، callback، شناسه فایل و اعداد اعتبارسنجی شوند.
- SQL پارامتری.
- محدودیت نرخ برای ورود، ارسال پیشنهاد، پیام، فایل، گزارش و عملیات مدیریتی.
- کنترل replay و idempotency.
- اعتبارسنجی فایل با نوع، اندازه، پسوند و در صورت امکان بررسی محتوایی/اسکن؛ پسوند به‌تنهایی کافی نیست.

### اسرار و لاگ
- BOT_TOKEN فقط Worker Secret باشد.
- secret webhook در secret/binding امن نگهداری شود.
- هیچ secret در GitHub، پیام خطا، URL، D1 یا log نباشد.
- لاگ‌ها حداقل داده لازم را داشته باشند؛ متن کامل پیام‌ها، مدارک، شماره تماس و رسیدها log نشوند.
- تنظیمات redaction پیش از استفاده واقعی بررسی شود.
- رویدادهای مدیر با actor، target، action، زمان و reason code ثبت شوند.

## 12. پشتیبان‌گیری و بازیابی

الزام محصول: حداقل ۳۰ نسخه روزانه و ۶ نسخه ماهانه رمزگذاری‌شده و آزمون بازیابی.

طرح اجرایی باید پیش از ساخت منابع با مستندات و هزینه جاری Cloudflare و محدودیت‌های Telegram تطبیق داده شود:
- نسخه‌های D1 با روش پشتیبانی‌شده و قابل بازیابی تهیه شوند.
- فایل‌های حجیم و مدارک هویتی نباید بدون رمزگذاری/کنترل دسترسی در backup قرار گیرند.
- کلید رمزگذاری خارج از فایل backup و خارج از Git نگهداری شود.
- حداقل یک بازیابی آزمایشی در محیط جداگانه انجام شود.
- محیط آزمایشی نباید به دیتابیس‌های پروژه‌های دیگر متصل باشد.
- دوره نگهداری backup و حذف امن آن ثبت شود.
- قبل از اعلام قابلیت backup کامل، باید بازیابی واقعی و شمارش نسخه‌ها آزمون شود.

استفاده از R2 یا کانال خصوصی تلگرام برای نسخه پشتیبان، انتخاب نهایی نشده است. ابتدا باید هزینه، محدودیت، محرمانگی و قابلیت بازیابی مقایسه شود؛ هیچ سرویس پولی بدون تأیید فعال نمی‌شود.

## 13. مهاجرت دیتابیس و ایمنی منابع

### قاعده حیاتی
در حساب Cloudflare چند D1 متعلق به پروژه‌های دیگر وجود دارد. هیچ‌یک نباید برای AICafeBot استفاده، تغییر، حذف یا migrate شوند.

### مسیر ایمن پیشنهادی
1. شناسایی قطعی Worker هدف و bindingهای آن، بدون تغییر.
2. طراحی migrationها و بازبینی نام جدول‌ها و کلیدها.
3. ایجاد D1 جدید با نام مشخص اختصاصی AICafeBot، پس از تأیید نهایی طرح و هزینه.
4. اتصال فقط همان D1 جدید به Worker هدف.
5. اجرای migration ابتدا در محیط محلی/آزمایشی.
6. اجرای تست schema، FK، unique constraints و rollback/recovery.
7. انتقال Worker به نسخه جدید پس از ثبت نسخه قبلی و روش بازگشت.
8. آزمون webhook، منو و مسیرهای قبلی تا اطمینان از حفظ قابلیت‌های سالم.
9. هیچ تغییری روی Worker یا D1 دیگر در همان حساب انجام نشود.

### معیار توقف ایمن
اگر نام binding، شناسه دیتابیس، محیط یا مالکیت منبع با قطعیت به AICafeBot تعلق نداشت، عملیات باید متوقف شود و منبع دست‌نخورده بماند.

## 14. راهبرد تست

### واحد
- قواعد وضعیت پروژه و پیشنهاد
- محاسبه بودجه و فیلتر اعلان
- محاسبه کمیسیون با عدد صحیح
- مجوزهای کارفرما/متخصص/مدیر
- انقضای پیشنهاد و تیکت
- بررسی شروط دروازه تحویل
- تولید و اعتبارسنجی متن قرارداد

### یکپارچه
- D1 migration از پایگاه خالی
- قیود یکتا و FK
- ثبت update تکراری
- outbox و retry
- قرارداد با تأییدهای جداگانه و نسخه‌محور
- رسید و جلوگیری از تأیید تکراری
- دسترسی فایل بر اساس پروژه
- تعلیق و بازگشایی گفت‌وگو

### انتهابه‌انتها
- ثبت‌نام و احراز هویت
- ثبت پروژه و انتشار
- ارسال پیشنهاد محرمانه
- مذاکره و قرارداد
- ارسال خروجی، پرداخت و کمیسیون
- تحویل نهایی و تکمیل
- ارزیابی دوطرفه
- گزارش و تیکت
- خطاهای Telegram و بازیابی

### امنیت
- تلاش دسترسی کاربر A به پروژه کاربر B
- دسترسی متخصص به پیشنهاد متخصص دیگر
- دسترسی به فایل بدون رابطه پروژه
- replay update و callback
- درخواست‌های پرتکرار و payload نامعتبر
- افشای secrets در خطا و log
- دسترسی غیرمجاز به عملیات مدیر
- تلاش برای تغییر/حذف دفتر مالی

## 15. تصمیم‌های فنی قطعی و موارد باز

### قطعی در این طرح
- Worker موجود، Telegram Bot API و یک D1 اختصاصی AICafeBot هسته نسخه اول هستند.
- منابع پروژه‌های دیگر خارج از محدوده‌اند.
- فایل‌ها تا حد امکان در آرشیو خصوصی تلگرام و فراداده در D1.
- outbox و idempotency برای اعلان‌ها و عملیات تکرارپذیر.
- قراردادها، اصلاحیه‌ها و دفتر مالی نسخه‌بندی و غیرقابل بازنویسی مستقیم.
- توسعه مرحله‌ای و migration نسخه‌بندی‌شده.
- فعلاً KV، R2، Queues و Durable Objects به معماری پایه افزوده نمی‌شوند.

### باز برای بررسی پیش از پیاده‌سازی
1. تکمیل و آزمون مجوزهای دسترسی، اطلاع‌رسانی حریم خصوصی و دوره نگهداری مدارک هویتی در آرشیو خصوصی تلگرام؛ حذف دائمی تضمین‌پذیر نیست و این ریسک پذیرفته شده است.
2. محدودیت واقعی اندازه فایل و رفتار آرشیو تلگرام برای انواع فایل.
3. سازوکار backup رمزگذاری‌شده ۳۰ روزانه و ۶ ماهانه و هزینه آن.
4. انتخاب واحد زمان ذخیره‌سازی در D1 و سیاست timezone.
5. روش MFA و بازیابی امن مدیر اصلی.
6. سیاست نگهداری raw Telegram updates و پیام‌های آرشیوی.
7. بررسی دقیق محدودیت‌های D1 و Worker در سهمیه رایگان فعلی.
8. تعیین نیاز واقعی به صف جداگانه در صورت حجم بالای اعلان‌ها.
9. جزئیات معماری تست/preview بدون اتصال تصادفی به منابع production.

## 16. چک‌لیست پیش از هر تغییر واقعی

- [ ] تأیید اینکه مخزن مقصد mfeyziaz-web/ai-cafe-platform است.
- [ ] تأیید اینکه Worker مقصد دقیقاً aicafebot است.
- [ ] ثبت وضعیت و نسخه قبلی Worker و راه بازگشت.
- [ ] تأیید شناسه D1 اختصاصی AICafeBot؛ هر شناسه دیگر ممنوع.
- [ ] بازبینی migration و اثر آن.
- [ ] بررسی هزینه و سهمیه سرویس.
- [ ] بررسی secrets و logging.
- [ ] اجرای تست در محیط جدا.
- [ ] آماده‌بودن rollback.
- [ ] پس از تغییر، آزمون سلامت و گزارش دقیق.

---

**وضعیت:** این سند صرفاً معماری پیشنهادی و مدل داده است. هیچ D1، R2، Queue، Cron Trigger یا binding جدیدی ایجاد نشده و Worker موجود تغییر نکرده است.
