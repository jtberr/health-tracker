import { describe, expect, it } from "vitest";
import details from "./__fixtures__/usda-details.json";
import search from "./__fixtures__/usda-search.json";
import {
  candidateForUsdaPortion,
  candidateTotals,
  canOfferUsdaPortions,
  normalizeUsdaFood,
  unitFromServingLabel,
  usdaPortionsFromFood,
  type FoodCandidate,
} from "./lookup";

/**
 * QA-REVIEWER independent Phase 6b unit checks, written from design doc §8 "Phase 6b":
 *   portion per-unit = per100 x gramWeight / 100 / quantity, dropping portions with no positive gram weight;
 *   rows show quantity x perUnit; portions offered only for USDA per-100 g results.
 */

const per100g = (calories100: number, protein100: number, sourceId = "747447"): FoodCandidate => ({
  source: "usda",
  sourceId,
  name: "x",
  quantity: 100,
  unit: "g",
  caloriesPerUnit: calories100 / 100,
  proteinGPerUnit: protein100 / 100,
  basis: "per100g",
});

describe("portion math matches the spec's formula on every captured real portion", () => {
  const all = Object.values(details as Record<string, unknown>).flatMap((food) => usdaPortionsFromFood(food));

  it("the captured details yield real portions to check against", () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
  });

  for (const [c100, p100] of [[31, 2.57], [34, 2.82], [900, 0], [0, 0], [371, 6.6]] as const) {
    it(`quantity x per-unit == per100 x gramWeight / 100 (calories ${c100}, protein ${p100})`, () => {
      for (const portion of all) {
        const picked = candidateForUsdaPortion(per100g(c100, p100), portion);
        expect(picked.quantity).toBe(portion.quantity);
        expect(picked.unit).toBe(portion.unit);
        expect(picked.caloriesPerUnit).toBeCloseTo((c100 * portion.gramWeight) / 100 / portion.quantity, 9);
        expect(picked.quantity * picked.caloriesPerUnit).toBeCloseTo((c100 * portion.gramWeight) / 100, 9);
        expect(picked.quantity * picked.proteinGPerUnit).toBeCloseTo((p100 * portion.gramWeight) / 100, 9);
        expect(picked.basis).toBeUndefined(); // a portion is a real serving, not the flat fallback
        expect(canOfferUsdaPortions(picked)).toBe(false); // can't loop back into another details fetch
      }
    });
  }

  it("every extracted portion has a positive gram weight and a positive quantity", () => {
    for (const p of all) {
      expect(p.gramWeight).toBeGreaterThan(0);
      expect(p.quantity).toBeGreaterThan(0);
      expect(p.unit.trim()).not.toBe("");
    }
  });
});

describe("usdaPortionsFromFood -- hostile / malformed input never throws and never yields an unusable portion", () => {
  const junk: unknown[] = [null, undefined, 0, "x", [], {}, { foodPortions: null }, { foodPortions: "x" }, { foodPortions: [null, 1, "a"] }];
  for (const input of junk) {
    it(`returns [] for ${JSON.stringify(input) ?? "undefined"}`, () => {
      expect(usdaPortionsFromFood(input)).toEqual([]);
    });
  }

  it("drops zero, negative, NaN and missing gram weights, and zero/negative amounts", () => {
    const out = usdaPortionsFromFood({
      foodPortions: [
        { amount: 1, gramWeight: 0, measureUnit: { name: "cup" } },
        { amount: 1, gramWeight: -5, measureUnit: { name: "cup" } },
        { amount: 1, gramWeight: "abc", measureUnit: { name: "cup" } },
        { amount: 1, measureUnit: { name: "cup" } },
        { amount: 0, gramWeight: 50, measureUnit: { name: "cup" } },
        { amount: -1, gramWeight: 50, measureUnit: { name: "cup" } },
        { amount: 1, gramWeight: 50, measureUnit: { name: "slice" } },
      ],
    });
    expect(out).toEqual([{ quantity: 1, unit: "slice", gramWeight: 50 }]);
  });

  it("never surfaces 'undetermined', 'RACC', 'Quantity not specified' or a numeric modifier code", () => {
    const out = usdaPortionsFromFood({
      foodPortions: [
        { amount: 1, gramWeight: 40, measureUnit: { name: "undetermined" } },
        { amount: 1, gramWeight: 40, measureUnit: { name: "RACC" } },
        { gramWeight: 40, portionDescription: "Quantity not specified", modifier: "90000" },
        { amount: 1, gramWeight: 40, modifier: "10205", measureUnit: { name: "undetermined" } },
      ],
    });
    expect(out).toEqual([]);
  });
});

describe("unitFromServingLabel -- adversarial shapes", () => {
  it("never reads a fraction as its numerator", () => {
    for (const [label, q] of [["1/2 cup", 0.5], ["3/4 cup", 0.75], ["1 1/2 cup", 1.5], ["2 1/4 tbsp", 2.25]] as const) {
      expect(unitFromServingLabel(label)?.quantity).toBe(q);
    }
  });

  it("rejects zero / zero-denominator / no-unit / word-first labels rather than producing a 0 or Infinity quantity", () => {
    for (const label of ["0 cup", "0/2 cup", "1/0 cup", "1 1/0 cup", "1/2", "cup", "about 1/2 cup", "½ cup", ""]) {
      const parsed = unitFromServingLabel(label);
      if (parsed) {
        expect(Number.isFinite(parsed.quantity)).toBe(true);
        expect(parsed.quantity).toBeGreaterThan(0);
      }
    }
    expect(unitFromServingLabel("0/2 cup")).toBeNull();
    expect(unitFromServingLabel("1 1/0 cup")).toBeNull();
    expect(unitFromServingLabel("1/2")).toBeNull();
  });

  it("a repeating fraction keeps quantity x per-unit equal to the label total (spec: rows show the real total)", () => {
    const c = normalizeUsdaFood({
      fdcId: 1,
      description: "Thirds",
      servingSize: 30,
      servingSizeUnit: "g",
      householdServingFullText: "1/3 cup",
      foodNutrients: [{ nutrientId: 1008, nutrientName: "Energy", unitName: "KCAL", value: 400 }],
    });
    expect(c).not.toBeNull();
    // 400 kcal / 100 g x 30 g = 120 kcal for the stated serving.
    expect(candidateTotals(c!).calories).toBe(120);
  });
});

describe("rows over the real captured search data", () => {
  const candidates = Object.values(search as Record<string, unknown[]>)
    .flat()
    .map((f) => normalizeUsdaFood(f))
    .filter((c): c is FoodCandidate => c !== null);

  it("no generic (Foundation / SR Legacy / FNDDS) result is labelled with anything but a per-100 basis", () => {
    const generic = (search as Record<string, Array<{ dataType?: string; fdcId?: number }>>);
    const genericIds = new Set(
      Object.values(generic).flat().filter((f) => f.dataType && f.dataType !== "Branded").map((f) => String(f.fdcId)),
    );
    const gs = candidates.filter((c) => genericIds.has(c.sourceId));
    expect(gs.length).toBeGreaterThan(5);
    for (const c of gs) {
      expect(c.basis).toBe("per100g");
      expect(canOfferUsdaPortions(c)).toBe(true);
    }
  });

  it("no row total is NaN/Infinity/negative, and a 100 g row total equals the per-100 figure (not the per-gram one)", () => {
    for (const c of candidates) {
      const t = candidateTotals(c);
      expect(Number.isFinite(t.calories)).toBe(true);
      expect(t.calories).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(t.proteinG)).toBe(true);
      if (c.basis) expect(t.calories).toBe(Math.round(c.caloriesPerUnit * 100));
    }
  });

  it("only USDA + per100g + numeric id is eligible for portions", () => {
    const base = per100g(31, 2.57);
    expect(canOfferUsdaPortions(base)).toBe(true);
    expect(canOfferUsdaPortions({ ...base, basis: "per100ml" })).toBe(false);
    expect(canOfferUsdaPortions({ ...base, basis: undefined })).toBe(false);
    expect(canOfferUsdaPortions({ ...base, source: "openfoodfacts" })).toBe(false);
    expect(canOfferUsdaPortions({ ...base, sourceId: "Broccoli, raw" })).toBe(false);
    expect(canOfferUsdaPortions({ ...base, sourceId: "../1" })).toBe(false);
  });
});
