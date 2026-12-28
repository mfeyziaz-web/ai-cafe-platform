# AICafeBot — طرح اولیه مدل داده D1

وضعیت: طرح مفهومی برای بازبینی؛ migration اجرایی هنوز ساخته/اعمال نشده است.

## اصول
- SQLite/D1؛ کلید اصلی داخلی و شناسه عمومی غیرقابل حدس.
- زمان‌ها در UTC به‌صورت ISO-8601 یا epoch استاندارد و در نمایش به منطقه زمانی کاربر تبدیل شوند.
- مبلغ به‌صورت عدد صحیح در کوچک‌ترین واحد پول داخلیِ مصوب ذخیره شود؛ نمایش MVP تومان است. تبدیل ریال/تومان باید در یک لایه واحد و مستند انجام شود تا خطای ضریب ۱۰ رخ ندهد.
- تمام جدول‌های دامنه created_at و در صورت نیاز updated_at داشته باشند.
- حذف نرم/ناشناس‌سازی مطابق سیاست داده؛ سوابق مالی و audit append-only.
- کلیدهای خارجی و unique constraints برای جلوگیری از داده یتیم/تکراری.
- متن فارسی برای جست‌وجو normalization شود؛ متن اصلی نیز حفظ شود.

## جداول پیشنهادی

### هویت و دسترسی
- users: telegram_user_id (unique)، display_name، status، locale، created_at.
- user_roles: user_id، role، granted_by، granted_at.
- identity_verifications: user_id، status، country، document_metadata_ref، reviewed_by، reviewed_at؛ از ذخیره غیرضروری تصویر مدرک در DB اجتناب شود.
- profile_specialists: user_id، bio، capacity_status، concurrent_capacity، experience_summary.
- profile_employers: user_id، bio، avatar_ref.
- skills، categories، user_skills: فهرست مهارت‌ها و ارتباط چندبه‌چند.
- portfolio_items: specialist_id، title، description، visibility_status، moderation_status.
- portfolio_files: portfolio_item_id، telegram_file_id، metadata، version.
- favorites: employer_id، specialist_id، notification_preferences؛ unique برای زوج.
- user_blocks: blocker_id، blocked_id، reason_private، created_at؛ unique برای زوج.
- user_notification_preferences: user_id، category، mode (instant/digest/mute) با محدودیت برای اعلان‌های ضروری.

### پروژه و اعلان
- projects: employer_id، title، description، category_id، budget_type، budget_min/max (در صورت وجود)، status، published_at، due_at.
- project_attachments: project_id، telegram_file_id، metadata، uploaded_by، access_scope.
- project_categories: category metadata و وضعیت فعال.
- project_notifications: project_id، recipient_id، delivery_status، dedupe_key، sent_at.
- project_watch/favorite اگر بعداً نیاز شد؛ متخصصان با فیلتر بودجه صرفاً در اعلان هدفمند فیلتر شوند نه در قابلیت مشاهده عمومی.

### پیشنهاد و مذاکره
- proposals: project_id، specialist_id، price_amount، currency، delivery_days، method_summary، status، submitted_at.
- proposal_versions: proposal_id، version_no، payload_snapshot، created_at.
- negotiations: project_id، employer_id، specialist_id، status؛ unique برای project/specialist/employer.
- negotiation_messages: negotiation_id، sender_id، message_type، body، created_at، telegram_message_id.
- negotiation_attachments: message_id، telegram_file_id، metadata.
- specialist_selections: project_id، proposal_id، selected_by، selected_at، response_deadline، status.

### قرارداد و تحویل
- contracts: project_id، employer_id، specialist_id، status، active_version_id، started_at، completed_at.
- contract_versions: contract_id، version_no، content_snapshot، content_hash، created_at، expires_at.
- contract_approvals: contract_version_id، user_id، decision، telegram_update_id، approved_at؛ unique برای version/user.
- contract_amendments: contract_id، proposed_by، reason، status، created_at.
- amendment_versions/approvals: snapshot و تأیید جداگانه هر دو طرف.
- deliverables: contract_id، submitted_by، status، submitted_at، final_flag.
- deliverable_files: deliverable_id، telegram_file_id، metadata، version_no.
- revision_requests: deliverable_id، requested_by، description، revision_no، status.
- schedule_change_requests: contract_id، requested_by، reason، old_due_at، proposed_due_at، status، decided_by.

### پرداخت و حسابرسی مالی
- payment_receipts: project_id، payer_id، payee_id، amount، currency، receipt_file_ref، status، reviewed_by، reviewed_at.
- payment_confirmations: receipt_id، user_id، confirmation_type، confirmed_at.
- commission_policies: version، rate/amount، effective_from؛ فقط پس از تعیین سیاست مالی فعال شود.
- commission_receipts: contract_id، specialist_id، amount، receipt_file_ref، status، reviewed_by، reviewed_at.
- ledger_entries: append-only، entry_type، amount، currency، related_entity، idempotency_key، created_at.
- financial_adjustments: original_entry_id، adjustment_reason، amount، approved_by.
- نرخ کمیسیون، مبنای محاسبه و مالیات تا تعیین نهایی، migration نباید فرض عددی کند.

### اختلاف و پشتیبانی
- complaints: project_id، complainant_id، respondent_id، category، description، status، priority، created_at.
- complaint_evidence: complaint_id، submitted_by، file_ref/message_ref، access_scope.
- complaint_responses: complaint_id، responder_id، body، created_at.
- complaint_decisions: complaint_id، manager_id، decision_type، reason، created_at.
- complaint_appeals: complaint_id، appellant_id، reason، status، decided_by.
- project_restrictions: project_id، restriction_type، reason، starts_at، ends_at، created_by.
- support_tickets: user_id، project_id nullable، subject، status، created_at، closed_at.
- support_messages: ticket_id، sender_id، body، file_ref، created_at.

### اعلان، فایل، audit و سیستم
- notifications: recipient_id، category، title، body، priority، read_at، dedupe_key.
- file_objects: telegram_file_id، file_unique_id، owner_id، project_id، purpose، mime_type، size_bytes، checksum nullable، availability_status.
- audit_events: actor_id، action، entity_type، entity_id، reason، metadata_redacted، created_at.
- processed_telegram_updates: update_id unique، status، processed_at.
- outbox_events: event_type، payload_ref، dedupe_key unique، status، attempts، next_attempt_at.
- idempotency_keys: scope، key، result_ref، created_at؛ unique برای scope/key.
- app_settings: key، value، updated_by، updated_at.

## قیود مهم
- پیشنهادها برای متخصصان دیگر قابل خواندن نیستند؛ کارفرما و مدیران مجاز می‌توانند همه پیشنهادهای همان پروژه را بخوانند.
- فایل/پیام/قرارداد فقط با مجوز مالکیت و نقش قابل خواندن است.
- کاربر مسدودشده یا تعلیق‌شده نمی‌تواند عملیات جدید ممنوع را انجام دهد؛ تعهدات و سوابق قبلی پاک نمی‌شوند.
- وضعیت مالی از روی پیام تلگرام استنتاج نمی‌شود؛ فقط transition معتبر با رسید، بررسی و تأیید مجاز.
- یک رسید/پرداخت/اعلان/آپدیت تلگرام نباید دوبار اثر دامنه‌ای ایجاد کند.
- project completed فقط پس از تأیید پرداخت پروژه، تأیید دریافت متخصص، تأیید کمیسیون و ارسال خروجی نهایی؛ تأیید دریافت کارفرما شرط نیست.
- هیچ‌یک از این جداول نباید در D1های متعلق به پروژه‌های دیگر ایجاد شوند.
