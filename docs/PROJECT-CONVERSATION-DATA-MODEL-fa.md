# مدل دادهٔ پروژه، پیشنهاد و گفت‌وگو

وضعیت: طرح مستند؛ هنوز migration یا جدول دامنه‌ای ایجاد نشده است. مبنا: MVP_SPEC و بخش ۶ TECHNICAL_ARCHITECTURE.

## ۱. اصول قطعی
- فقط D1 اختصاصی AICafeBot؛ هیچ D1 متعلق به پروژه دیگر استفاده یا تغییر نمی‌کند.
- فقط زیرساخت کاملاً رایگان و بدون روش پرداخت؛ R2 و سرویس نیازمند checkout/billing ممنوع.
- شناسه‌های داخلی تصادفی؛ روابط با `users.id`، نه Telegram user ID.
- ثبت پروژه و پیشنهاد فقط برای حساب فعال و احراز هویت‌شده.
- پیشنهادها برای متخصصان دیگر محرمانه؛ کارفرمای مالک همه را می‌بیند و هر متخصص فقط پیشنهاد خود را.
- برای هر زوج کارفرما/متخصص در هر پروژه یک گفت‌وگوی مستقل.
- فایل در D1 ذخیره نمی‌شود؛ فقط metadata و ارجاع به آرشیو خصوصی تلگرام.
- آرشیو هویتی از آرشیو پروژه جداست؛ هیچ رابطه پروژه/پیام به جدول هویتی وجود ندارد. نام جداول و قرارداد FK در `ARCHIVE-DOMAIN-RELATIONSHIP-DECISION-fa.md` و `TELEGRAM-ARCHIVE-METADATA-DESIGN-fa.md` تثبیت شده است.
- این سند مجوز ساخت کانال، دریافت مدرک واقعی، webhook واقعی یا انتشار Production نیست.

## ۲. دامنهٔ مرحلهٔ اول
جداول پیشنهادی:
1. `categories`
2. `projects`
3. `project_events`
4. `proposals`
5. `proposal_versions`
6. `proposal_negotiations`
7. `conversations`
8. `conversation_messages`
9. `project_file_links` و `message_file_links`

پروفایل کامل، نمونه‌کار، قرارداد، مراحل اجرا، پرداخت، اختلاف، اعلان و پشتیبانی در migrationهای بعدی می‌آیند.

## ۳. موجودیت‌ها و قواعد

### categories
`id`, `parent_id` nullable self-FK, `slug` UNIQUE, `name`, `is_active`, `sort_order`.
دسته دارای پروژه حذف نمی‌شود؛ فقط غیرفعال می‌شود.

### projects
`id`, `employer_user_id` FK users, `category_id` FK categories, `title`, `description`, `expected_deliverables`, `additional_terms`, `budget_type`, `budget_fixed`, `budget_min`, `budget_max`, `currency`, `due_at`, `status`, `visibility_status`, `proposals_paused`, `created_at`, `updated_at`, `published_at`, `completed_at`.

- budget_type فقط `fixed`, `range`, `negotiable`.
- fixed: مبلغ مثبت؛ min/max خالی. range: min و max مثبت و min≤max؛ fixed خالی. negotiable: هر سه مقدار عددی خالی.
- currency کد استاندارد؛ مبلغ integer در کوچک‌ترین واحد تعریف‌شده، نه float.
- status: `draft`, `pending_review`, `published`, `paused`, `cancelled`, `completed`, `rejected`.
- visibility_status: `public` یا `hidden`. پنهان‌سازی با لغو فرق دارد و سوابق را حفظ می‌کند.
- توقف پیشنهادها مستقل از وضعیت پروژه است.
- انتشار پس از تأیید کارفرما و بررسی مدیریتی مجاز است.

### project_events
`id`, `project_id`, `actor_user_id`, `event_type`, `old_value_json`, `new_value_json`, `reason_code`, `created_at`.
Append-only؛ متن پیام، مدرک، secret یا PII در JSON رویداد ثبت نشود.

### proposals
`id`, `project_id`, `specialist_user_id`, `status`, `price_amount`, `currency`, `estimated_duration_value`, `estimated_duration_unit`, `method_text`, `deliverables_text`, `additional_terms`, `valid_until`, `selected_at`, `withdrawn_at`, `created_at`, `updated_at`.
Status: `active`, `selected`, `withdrawn`, `expired`, `rejected`, `closed`.
قید UNIQUE(project_id, specialist_user_id): یک پیشنهاد اصلی برای هر متخصص در پروژه؛ تغییرات با نسخه‌بندی همان پیشنهاد ثبت می‌شوند. متخصص دیگر هرگز نباید پیشنهاد را ببیند. پس از انتخاب، ویرایش/لغو یک‌طرفه ممنوع است.

### proposal_versions
`id`, `proposal_id`, `version_no`, `content_json`, `changed_by_user_id`, `change_reason_code`, `created_at`.
UNIQUE(proposal_id, version_no). نسخه اولیه شماره ۱؛ نسخه‌ها immutable.

### proposal_negotiations
`id`, `proposal_id`, `requested_by_user_id`, `change_type`, `request_json`, `response_status`, `created_at`, `responded_at`.
response_status: `pending`, `accepted`, `rejected`, `counter_proposed`, `withdrawn`. هر درخواست/پاسخ سابقه جدا دارد. پذیرش مذاکره یا انتخاب اولیه، قرارداد فعال ایجاد نمی‌کند.

### conversations
`id`, `project_id`, `employer_user_id`, `specialist_user_id`, `status`, `reopened_by_admin_until`, `created_at`, `closed_at`, `updated_at`.
UNIQUE(project_id, employer_user_id, specialist_user_id). فقط پس از وجود پیشنهاد همان متخصص در همان پروژه ایجاد شود. پس از تکمیل پروژه گفت‌وگوی قبلی می‌تواند باز بماند، اما همکاری تازه از آن آغاز نمی‌شود. بازگشایی موقت در تعلیق فقط با مجوز مدیر اصلی، اطلاع طرفین، مهلت انقضا و رویداد ممیزی.

### conversation_messages
`id`, `conversation_id`, `sender_user_id`, `message_type`, `body_text`, `moderation_status`, `created_at`, `edited_at`.
message_type: `text`, `system`, `file`; moderation_status: `visible`, `reported`, `hidden`. پیام ثبت‌شده به‌طور پیش‌فرض حذف فیزیکی نمی‌شود. پیام سیستمی نمی‌تواند جایگزین تأیید قرارداد یا پرداخت شود.

## ۴. پیوند فایل
- `project_file_links(project_id, archive_file_id, uploaded_by_user_id, purpose, created_at)`
- `message_file_links(message_id, archive_file_id)`
- هر دو ستون `archive_file_id` فقط FK به `telegram_project_archive_files(id)` دارند؛ هرگز به جدول هویتی اشاره نمی‌کنند.
- `archive_kind` در جدول غیرهویتی باید با کاربرد پیوند سازگار باشد؛ purpose در allowlist: `reference`, `attachment`, `deliverable`.
- هیچ FK از پروژه/پیام/نمونه‌کار به `telegram_identity_archive_files` وجود ندارد.
- پیش از ارسال مجدد فایل، Worker باید مالکیت پروژه، عضویت در گفت‌وگو و وضعیت حساب را سمت سرور بررسی کند. file_id یا شناسه پیام به‌تنهایی مجوز نیست.
- مدارک هویتی فقط به `identity_verification_id` در جدول مستقل هویتی متصل‌اند.

## ۵. شاخص‌ها و قیود
- projects(employer_user_id, status, created_at)
- projects(status, visibility_status, category_id, published_at)
- project_events(project_id, created_at)
- proposals(project_id, status, created_at)
- proposals(specialist_user_id, status, valid_until)
- UNIQUE proposals(project_id, specialist_user_id)
- UNIQUE proposal_versions(proposal_id, version_no)
- UNIQUE conversations(project_id, employer_user_id, specialist_user_id)
- conversation_messages(conversation_id, created_at)
- FKهای تاریخی با ON DELETE RESTRICT؛ حذف حساب از مسیر ناشناس‌سازی، نه cascade کور.
- همه enumها CHECK؛ زمان UTC با قالب ثابت.

## ۶. ماتریس مجوز
| داده | کارفرمای مالک | متخصص صاحب پیشنهاد | متخصص دیگر | مدیر مجاز |
|---|---|---|---|---|
| خلاصه عمومی پروژه منتشرشده | بله | بله | بله | بله |
| شرح و فایل خصوصی پروژه | بله | پس از ورود به گفت‌وگوی همان پروژه | خیر | طبق نقش |
| پیشنهادها | همه پروژه | فقط خودش | خیر | طبق مجوز |
| مذاکره | همه پروژه | فقط خودش | خیر | طبق مجوز |
| گفت‌وگو/پیام | گفت‌وگوهای همان پروژه | فقط گفت‌وگوی خودش | خیر | طبق مجوز |
| مدارک هویتی | خیر | خیر | خیر | فقط مجوز مستقل آرشیو هویتی |

هر query باید مجوز را از رابطه‌های D1 محاسبه کند؛ اعتماد به callback، شناسه قابل حدس یا داده ارسالی کاربر ممنوع.

## ۷. اتمیک بودن
- ایجاد پروژه + رویداد، انتشار + رویداد، پیشنهاد + نسخه اولیه در D1 batch اتمیک.
- ایجاد گفت‌وگو idempotent و محافظت‌شده با قید یکتا.
- انتخاب متخصص با کنترل اتمیک تا دو انتخاب فعال برای یک پروژه رخ ندهد.
- هیچ درخواست شبکه‌ای Telegram داخل تراکنش D1 اجرا نشود.
- پردازش دامنه‌ای با inbox processed marker مطابق الگوی commit اتمیک موجود انجام شود.

## ۸. موارد عمداً خارج از این migration
پروفایل/مهارت و ظرفیت؛ مدل حقوقی قرارداد و شواهد تأیید؛ مراحل و تحویل؛ پرداخت مستقیم، رسید، کمیسیون و دفتر مالی؛ گزارش/مدیریت محتوا و اعتراض؛ اعلان‌ها؛ retention و ناشناس‌سازی نهایی. این موارد نباید با مقدار پیش‌فرض حدسی وارد migration اول شوند.

## ۹. مسیر امن اجرا
1. تطبیق سند با MVP و schema هویت موجود.
2. استفاده از نام دقیق جدول غیرهویتی `telegram_project_archive_files` برای FKهای فایل.
3. تهیه migration برای جداول همین سند.
4. تست CHECK/FK/UNIQUE، محرمانگی پیشنهاد، جداسازی گفت‌وگو، رقابت هم‌زمان و rollback در D1 محلی.
5. اجرای migration فقط روی D1 آزمایشی اختصاصی پس از تأیید binding.
6. هیچ Production، webhook واقعی، کانال واقعی یا ارسال فایل واقعی در این مرحله.
