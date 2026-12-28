export type ProjectBudget =
  | { type: "fixed"; fixed: number; currency: string }
  | { type: "range"; min: number; max: number; currency: string }
  | { type: "negotiable" }
  | { type: "unspecified" };

export interface SpecialistBudgetPreference {
  minBudget: number | null;
  maxBudget: number | null;
  currency: string | null;
  enabled: boolean;
}

/**
 * Budget-only notification eligibility. With no budget bounds, the specialist
 * receives eligible projects regardless of whether the budget is negotiable
 * or unspecified. Once a bound is configured, unpriced projects are excluded.
 * Range budgets match when their interval overlaps the specialist's interval.
 */
export function matchesProjectBudgetPreference(
  budget: ProjectBudget,
  preference: SpecialistBudgetPreference | null,
): boolean {
  if (preference?.enabled === false) return false;
  if (!preference || (preference.minBudget === null && preference.maxBudget === null)) {
    return true;
  }
  if (budget.type === "negotiable" || budget.type === "unspecified") return false;
  if (!preference.currency || budget.currency !== preference.currency) return false;

  const projectMin = budget.type === "fixed" ? budget.fixed : budget.min;
  const projectMax = budget.type === "fixed" ? budget.fixed : budget.max;
  if (!Number.isSafeInteger(projectMin) || !Number.isSafeInteger(projectMax)
      || projectMin <= 0 || projectMax < projectMin) return false;

  if (preference.minBudget !== null && projectMax < preference.minBudget) return false;
  if (preference.maxBudget !== null && projectMin > preference.maxBudget) return false;
  return true;
}
