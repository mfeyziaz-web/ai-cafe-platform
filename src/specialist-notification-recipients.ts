import {
  matchesProjectBudgetPreference,
  type ProjectBudget,
} from "./specialist-notification-matching";

export interface EligibleSpecialistRecipient {
  specialistUserId: string;
}

interface CandidateRow {
  specialistUserId: string;
  minBudget: number | null;
  maxBudget: number | null;
  currency: string | null;
  enabled: number | null;
}

/**
 * Finds notification candidates only. This function does not send Telegram
 * messages. A recipient must be active, hold the specialist role, and have
 * an approved identity verification.
 *
 * When projectCategoryId is provided, specialists with category preferences
 * must have selected the project's category or one of its ancestors. A
 * specialist with no category preferences remains eligible for all categories
 * until they configure this optional filter.
 */
export async function listEligibleSpecialistRecipients(
  db: D1Database,
  budget: ProjectBudget,
  projectCategoryId?: string,
): Promise<EligibleSpecialistRecipient[]> {
  const result = await db.prepare(`
    WITH RECURSIVE category_ancestors(id, parent_id) AS (
      SELECT id, parent_id FROM categories WHERE id = ?
      UNION ALL
      SELECT parent.id, parent.parent_id
      FROM categories parent
      JOIN category_ancestors child ON child.parent_id = parent.id
    )
    SELECT
      u.id AS specialistUserId,
      pref.min_budget AS minBudget,
      pref.max_budget AS maxBudget,
      pref.currency AS currency,
      pref.enabled AS enabled
    FROM users u
    JOIN user_roles r
      ON r.user_id = u.id AND r.role = 'specialist'
    LEFT JOIN specialist_notification_preferences pref
      ON pref.specialist_user_id = u.id
    WHERE u.status = 'active'
      AND EXISTS (
        SELECT 1
        FROM identity_verifications v
        WHERE v.user_id = u.id AND v.status = 'approved'
      )
      AND (
        ? IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM specialist_category_preferences own_pref
          WHERE own_pref.specialist_user_id = u.id
        )
        OR EXISTS (
          SELECT 1
          FROM specialist_category_preferences selected
          JOIN category_ancestors ancestor
            ON ancestor.id = selected.category_id
          WHERE selected.specialist_user_id = u.id
        )
      )
    ORDER BY u.id
  `).bind(projectCategoryId ?? null, projectCategoryId ?? null).all<CandidateRow>();

  if (!result.success) {
    throw new Error("specialist_notification_candidates_storage_error");
  }

  return (result.results ?? [])
    .filter((row) => matchesProjectBudgetPreference(
      budget,
      row.enabled === null
        ? null
        : {
            minBudget: row.minBudget,
            maxBudget: row.maxBudget,
            currency: row.currency,
            enabled: row.enabled === 1,
          },
    ))
    .map((row) => ({ specialistUserId: row.specialistUserId }));
}
