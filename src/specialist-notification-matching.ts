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

function isValidAmount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isValidCurrency(value: string): boolean {
  return /^[A-Z]{3}$/.test(value);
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

  const minBudget = preference.minBudget;
  const maxBudget = preference.maxBudget;
  if ((minBudget !== null && !isValidAmount(minBudget))
      || (maxBudget !== null && !isValidAmount(maxBudget))
      || (minBudget !== null && maxBudget !== null && maxBudget < minBudget)
      || !preference.currency || !isValidCurrency(preference.currency)) {
    return false;
  }

  if (budget.type === "negotiable" || budget.type === "unspecified") return false;
  if (!isValidCurrency(budget.currency) || budget.currency !== preference.currency) return false;

  const projectMin = budget.type === "fixed" ? budget.fixed : budget.min;
  const projectMax = budget.type === "fixed" ? budget.fixed : budget.max;
  if (!isValidAmount(projectMin) || !isValidAmount(projectMax) || projectMax < projectMin) {
    return false;
  }

  if (minBudget !== null && projectMax < minBudget) return false;
  if (maxBudget !== null && projectMin > maxBudget) return false;
  return true;
}
