import { describe, expect, it } from "vitest";
import { matchesProjectBudgetPreference } from "../src/specialist-notification-matching";

const preference = {
  minBudget: 500,
  maxBudget: 1500,
  currency: "EUR",
  enabled: true,
};

describe("specialist project notification budget matching", () => {
  it("allows all budget types when no budget bounds are configured", () => {
    const noFilter = { minBudget: null, maxBudget: null, currency: null, enabled: true };
    expect(matchesProjectBudgetPreference({ type: "negotiable" }, noFilter)).toBe(true);
    expect(matchesProjectBudgetPreference({ type: "unspecified" }, null)).toBe(true);
  });

  it("matches fixed budgets inside inclusive bounds", () => {
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 500, currency: "EUR" }, preference)).toBe(true);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 1500, currency: "EUR" }, preference)).toBe(true);
  });

  it("rejects fixed budgets outside bounds and different currencies", () => {
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 499, currency: "EUR" }, preference)).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 1501, currency: "EUR" }, preference)).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "USD" }, preference)).toBe(false);
  });

  it("matches overlapping ranges but rejects disjoint ranges", () => {
    expect(matchesProjectBudgetPreference({ type: "range", min: 400, max: 600, currency: "EUR" }, preference)).toBe(true);
    expect(matchesProjectBudgetPreference({ type: "range", min: 1600, max: 2000, currency: "EUR" }, preference)).toBe(false);
  });

  it("does not send unpriced projects to specialists with budget filters", () => {
    expect(matchesProjectBudgetPreference({ type: "negotiable" }, preference)).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "unspecified" }, preference)).toBe(false);
  });

  it("respects disabled preferences and rejects malformed project ranges", () => {
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "EUR" }, { ...preference, enabled: false })).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "range", min: 900, max: 100, currency: "EUR" }, preference)).toBe(false);
  });

  it("rejects malformed preference bounds and non-ISO currency codes", () => {
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "EUR" }, { ...preference, minBudget: 0 })).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "EUR" }, { ...preference, minBudget: 1600, maxBudget: 1500 })).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "eur" }, preference)).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: 900, currency: "EURO" }, preference)).toBe(false);
  });

  it("rejects unsafe integer amounts", () => {
    expect(matchesProjectBudgetPreference({ type: "fixed", fixed: Number.MAX_SAFE_INTEGER + 1, currency: "EUR" }, preference)).toBe(false);
    expect(matchesProjectBudgetPreference({ type: "range", min: 500, max: Number.MAX_SAFE_INTEGER + 1, currency: "EUR" }, preference)).toBe(false);
  });
});
