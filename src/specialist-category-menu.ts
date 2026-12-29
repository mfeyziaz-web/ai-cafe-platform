import type { SpecialistCategoryPreference } from "./specialist-category-preferences";

export interface ActiveCategory {
  id: string;
  name: string;
  parentId: string | null;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface SpecialistCategoryMenu {
  text: string;
  page: number;
  pageCount: number;
  totalCategories: number;
  selectedCount: number;
  replyMarkup: { inline_keyboard: InlineKeyboardButton[][] };
}

const PAGE_SIZE = 8;
const SAFE_CALLBACK_CATEGORY_ID = /^[a-zA-Z0-9_-]{8,48}$/;
const CALLBACK_PREFIX_BYTES = 11; // "sc1:remove:"
const MAX_CALLBACK_BYTES = 64;

/**
 * Builds a deterministic Telegram inline-keyboard model. It performs no
 * network calls and does not send or edit Telegram messages.
 */
export function buildSpecialistCategoryMenu(
  categories: ActiveCategory[],
  preferences: SpecialistCategoryPreference[],
  requestedPage = 0,
): SpecialistCategoryMenu {
  if (!Number.isInteger(requestedPage) || requestedPage < 0) {
    throw new Error("invalid_specialist_category_page");
  }

  const unique = new Set<string>();
  const safeCategories = categories.filter((category) => {
    if (!SAFE_CALLBACK_CATEGORY_ID.test(category.id) || unique.has(category.id)) return false;
    unique.add(category.id);
    return category.name.trim().length > 0;
  });
  const selected = new Set(preferences.map((preference) => preference.categoryId));
  const pageCount = Math.max(1, Math.ceil(safeCategories.length / PAGE_SIZE));
  const page = Math.min(requestedPage, pageCount - 1);
  const visible = safeCategories.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const keyboard: InlineKeyboardButton[][] = visible.map((category) => {
    const isSelected = selected.has(category.id);
    const action = isSelected ? "remove" : "add";
    const callbackData = `sc1:${action}:${category.id}`;
    if (new TextEncoder().encode(callbackData).byteLength > MAX_CALLBACK_BYTES ||
        new TextEncoder().encode(callbackData).byteLength > CALLBACK_PREFIX_BYTES + category.id.length) {
      throw new Error("specialist_category_callback_too_large");
    }
    return [{
      text: `${isSelected ? "✓ " : "＋ "}${category.name.trim().slice(0, 48)}`,
      callback_data: callbackData,
    }];
  });

  if (pageCount > 1) {
    const navigation: InlineKeyboardButton[] = [];
    if (page > 0) navigation.push({ text: "صفحه قبل", callback_data: `sc1:page:${page - 1}` });
    if (page < pageCount - 1) navigation.push({ text: "صفحه بعد", callback_data: `sc1:page:${page + 1}` });
    if (navigation.length > 0) keyboard.push(navigation);
  }

  const text = [
    "دسته‌بندی‌های مورد علاقه برای دریافت اعلان پروژه‌ها",
    "برای افزودن یا حذف، روی دسته‌بندی بزنید.",
    "اگر هیچ دسته‌ای انتخاب نکنید، اعلان‌ها محدود به دسته خاصی نخواهند بود.",
    `صفحه ${page + 1} از ${pageCount} — انتخاب‌شده: ${selected.size}`,
  ].join("\n");

  return {
    text,
    page,
    pageCount,
    totalCategories: safeCategories.length,
    selectedCount: selected.size,
    replyMarkup: { inline_keyboard: keyboard },
  };
}

/** Loads active categories and predicts an optional pending preference change for an atomic menu edit. */
export async function loadSpecialistCategoryMenu(
  db: D1Database,
  specialistUserId: string,
  page = 0,
  pendingChange?: { action: "add" | "remove"; categoryId: string },
): Promise<SpecialistCategoryMenu> {
  const eligible = await db.prepare(`
    SELECT u.id
    FROM users u
    JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
    WHERE u.id = ? AND u.status = 'active'
      AND EXISTS (
        SELECT 1 FROM identity_verifications v
        WHERE v.user_id = u.id AND v.status = 'approved'
      )
    LIMIT 1
  `).bind(specialistUserId).first<{ id: string }>();
  if (!eligible) throw new Error("specialist_category_preferences_not_authorized");

  const [categoryResult, preferenceResult] = await Promise.all([
    db.prepare(`
      SELECT id, name, parent_id AS parentId
      FROM categories
      WHERE is_active = 1
      ORDER BY sort_order, name, id
    `).all<ActiveCategory>(),
    db.prepare(`
      SELECT pref.category_id AS categoryId,
             c.name AS categoryName,
             c.parent_id AS parentCategoryId
      FROM specialist_category_preferences pref
      JOIN categories c ON c.id = pref.category_id AND c.is_active = 1
      WHERE pref.specialist_user_id = ?
      ORDER BY c.sort_order, c.name, c.id
    `).bind(specialistUserId).all<SpecialistCategoryPreference>(),
  ]);

  if (!categoryResult.success || !preferenceResult.success) {
    throw new Error("specialist_category_preferences_storage_error");
  }
  const categories = categoryResult.results ?? [];
  const preferences = [...(preferenceResult.results ?? [])];
  if (pendingChange) {
    const exists = preferences.some((item) => item.categoryId === pendingChange.categoryId);
    if (pendingChange.action === "remove") {
      for (let index = preferences.length - 1; index >= 0; index -= 1) {
        if (preferences[index].categoryId === pendingChange.categoryId) preferences.splice(index, 1);
      }
    } else if (!exists && preferences.length < 50) {
      const category = categories.find((item) => item.id === pendingChange.categoryId);
      if (category) {
        preferences.push({
          categoryId: category.id,
          categoryName: category.name,
          parentCategoryId: category.parentId,
        });
      }
    }
  }
  return buildSpecialistCategoryMenu(categories, preferences, page);
}
