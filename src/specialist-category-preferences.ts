export interface SpecialistCategoryPreference {
  categoryId: string;
  categoryName: string;
  parentCategoryId: string | null;
}

const SAFE_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_CATEGORY_PREFERENCES = 50;

function validateReferences(specialistUserId: string, categoryIds: string[]): void {
  if (!SAFE_ID.test(specialistUserId)) throw new Error("invalid_specialist_reference");
  if (categoryIds.length > MAX_CATEGORY_PREFERENCES) {
    throw new Error("too_many_specialist_category_preferences");
  }
  if (categoryIds.some((id) => !SAFE_ID.test(id))) {
    throw new Error("invalid_specialist_category_reference");
  }
  if (new Set(categoryIds).size !== categoryIds.length) {
    throw new Error("duplicate_specialist_category_preference");
  }
}

/** Returns the active specialist's selected categories, without exposing profile data. */
export async function listSpecialistCategoryPreferences(
  db: D1Database,
  specialistUserId: string,
): Promise<SpecialistCategoryPreference[]> {
  if (!SAFE_ID.test(specialistUserId)) throw new Error("invalid_specialist_reference");

  const result = await db.prepare(`
    SELECT c.id AS categoryId, c.name AS categoryName, c.parent_id AS parentCategoryId
    FROM specialist_category_preferences pref
    JOIN users u ON u.id = pref.specialist_user_id
    JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
    JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
    JOIN categories c ON c.id = pref.category_id AND c.is_active = 1
    WHERE pref.specialist_user_id = ? AND u.status = 'active'
    ORDER BY c.sort_order, c.name, c.id
  `).bind(specialistUserId).all<SpecialistCategoryPreference>();

  if (!result.success) throw new Error("specialist_category_preferences_storage_error");
  return result.results ?? [];
}

/**
 * Replaces the complete preference set in one D1 batch. Only active,
 * identity-approved specialists can change preferences, and only active
 * categories may be selected. An empty list restores broad category matching.
 */
export async function setSpecialistCategoryPreferences(
  db: D1Database,
  specialistUserId: string,
  categoryIds: string[],
  now = new Date().toISOString(),
): Promise<{ categoryIds: string[] }> {
  validateReferences(specialistUserId, categoryIds);
  if (!Number.isFinite(Date.parse(now))) throw new Error("invalid_specialist_category_timestamp");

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

  if (categoryIds.length > 0) {
    const placeholders = categoryIds.map(() => "?").join(", ");
    const categories = await db.prepare(`
      SELECT id FROM categories WHERE is_active = 1 AND id IN (${placeholders})
    `).bind(...categoryIds).all<{ id: string }>();
    if (!categories.success) throw new Error("specialist_category_preferences_storage_error");
    if ((categories.results ?? []).length !== categoryIds.length) {
      throw new Error("specialist_category_not_available");
    }
  }

  const statements = [
    db.prepare("DELETE FROM specialist_category_preferences WHERE specialist_user_id = ?")
      .bind(specialistUserId),
    ...categoryIds.map((categoryId) => db.prepare(`
      INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at)
      VALUES (?, ?, ?)
    `).bind(specialistUserId, categoryId, new Date(Date.parse(now)).toISOString())),
  ];
  const results = await db.batch(statements);
  if (results.some((result) => !result.success)) {
    throw new Error("specialist_category_preferences_storage_error");
  }
  return { categoryIds: [...categoryIds] };
}

/** Adds one active category; duplicate selection is safely idempotent. */
export async function addSpecialistCategoryPreference(
  db: D1Database,
  specialistUserId: string,
  categoryId: string,
  now = new Date().toISOString(),
): Promise<void> {
  validateReferences(specialistUserId, [categoryId]);
  if (!Number.isFinite(Date.parse(now))) throw new Error("invalid_specialist_category_timestamp");

  const result = await db.prepare(`
    INSERT INTO specialist_category_preferences (specialist_user_id, category_id, created_at)
    SELECT u.id, c.id, ?
    FROM users u
    JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
    JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
    JOIN categories c ON c.id = ? AND c.is_active = 1
    WHERE u.id = ? AND u.status = 'active'
    ON CONFLICT(specialist_user_id, category_id) DO NOTHING
  `).bind(new Date(Date.parse(now)).toISOString(), categoryId, specialistUserId).run();

  if (!result.success) throw new Error("specialist_category_preferences_storage_error");
  if (result.meta.changes !== 1) {
    const existing = await db.prepare(`
      SELECT 1 FROM specialist_category_preferences
      WHERE specialist_user_id = ? AND category_id = ?
    `).bind(specialistUserId, categoryId).first();
    if (!existing) throw new Error("specialist_category_not_available_or_not_authorized");
  }
}

/** Removing a missing preference is intentionally idempotent. */
export async function removeSpecialistCategoryPreference(
  db: D1Database,
  specialistUserId: string,
  categoryId: string,
): Promise<void> {
  validateReferences(specialistUserId, [categoryId]);
  const result = await db.prepare(`
    DELETE FROM specialist_category_preferences
    WHERE specialist_user_id = ? AND category_id = ?
      AND EXISTS (
        SELECT 1 FROM users u
        JOIN user_roles r ON r.user_id = u.id AND r.role = 'specialist'
        JOIN identity_verifications v ON v.user_id = u.id AND v.status = 'approved'
        WHERE u.id = specialist_category_preferences.specialist_user_id
          AND u.status = 'active'
      )
  `).bind(specialistUserId, categoryId).run();
  if (!result.success) throw new Error("specialist_category_preferences_storage_error");
}
