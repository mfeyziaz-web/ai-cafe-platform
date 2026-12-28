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
 * an approved identity verification. Budget preferences are then applied.
 */
export async function listEligibleSpecialistRecipients(
  db: D1Database,
  budget: ProjectBudget,
): Promise<EligibleSpecialistRecipient[]> {
  const result = await db.prepare(`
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
    ORDER BY u.id
  `).all<CandidateRow>();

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
