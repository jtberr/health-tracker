/**
 * Phase 6b: tests built from REAL USDA FoodData Central responses (captured 2026-12-01, trimmed to the
 * fields the normalizers read -- see `__fixtures__/`; no API key is in either file). Every earlier USDA
 * fixture in the repo was hand-written, so the serving branch had never been checked against real data.
 *
 * What the real data showed (and these tests pin):
 * - Foundation / SR Legacy / Survey (FNDDS) search results carry NO servingSize / householdServingFullText,
 *   so they can only ever be the flat per-100 g candidate from search alone.
 * - Branded results do carry them, but spell units "GRM"/"MLT"/"ONZ"/"OZA", and use fractions ("1/2 cup").
 * - The details endpoint's `foodPortions` has three shapes (Foundation / SR Legacy / FNDDS).
 */
import { describe, expect, it } from "vitest";
import searchFixture from "./__fixtures__/usda-search.json";
import detailsFixture from "./__fixtures__/usda-details.json";
import {
  candidateForUsdaPortion,
  candidateTotals,
  canOfferUsdaPortions,
  normalizeUsdaFood,
  usdaPortionsFromFood,
  type FoodCandidate,
} from "./lookup";

type RawFood = { fdcId: number; dataType: string; description: string; householdServingFullText?: string };
const search = searchFixture as unknown as Record<string, RawFood[]>;
const details = detailsFixture as unknown as Record<string, unknown>;

function find(query: string, predicate: (f: RawFood) => boolean): RawFood {
  const hit = search[query].find(predicate);
  if (!hit) throw new Error(`fixture missing for ${query}`);
  return hit;
}

describe("normalizeUsdaFood against real search responses", () => {
  it("every generic (non-Branded) result is the per-100 g candidate -- they carry no serving fields", () => {
    const generics = Object.values(search)
      .flat()
      .filter((f) => f.dataType !== "Branded");
    expect(generics.length).toBeGreaterThan(10);
    for (const food of generics) {
      expect(food).not.toHaveProperty("servingSize");
      expect(food).not.toHaveProperty("householdServingFullText");
      expect(normalizeUsdaFood(food)).toMatchObject({ quantity: 100, unit: "g", basis: "per100g" });
    }
  });

  it("Foundation broccoli: 100 g is 31 kcal -- the row total, not the 0.31 per-gram figure", () => {
    const candidate = normalizeUsdaFood(find("broccoli", (f) => f.dataType === "Foundation"))!;
    expect(candidateTotals(candidate).calories).toBe(31);
  });

  it("a Foundation record with only Atwater energy (2047) is kept, not dropped", () => {
    const puffedRice = find("white rice", (f) => f.description === "Rice, white, puffed");
    expect(normalizeUsdaFood(puffedRice)).toMatchObject({ quantity: 100, unit: "g" });
  });

  it("a fraction label ('1/2 cup') now produces a real serving instead of falling back to 100 g", () => {
    const half = find("white rice", (f) => f.householdServingFullText === "1/2 cup");
    expect(normalizeUsdaFood(half)).toMatchObject({ quantity: 0.5, unit: "cup" });
    const twoThirds = find("broccoli", (f) => f.householdServingFullText === "2/3 cup");
    expect(normalizeUsdaFood(twoThirds)).toMatchObject({ quantity: 0.667, unit: "cup" });
  });

  it("a serving's total equals the label total (quantity x per-unit survives fraction rounding)", () => {
    const twoThirds = normalizeUsdaFood(find("broccoli", (f) => f.householdServingFullText === "2/3 cup"))!;
    const threeQuarters = normalizeUsdaFood(find("broccoli", (f) => f.householdServingFullText === "3/4 cup"))!;
    expect(candidateTotals(twoThirds).calories).toBe(25);
    expect(candidateTotals(threeQuarters).calories).toBe(20);
  });

  it("spells 'ONZ' as oz, 'OZA' as fl oz and 'GRM' as g", () => {
    expect(normalizeUsdaFood(find("chicken breast", (f) => f.householdServingFullText === "2 ONZ"))).toMatchObject({
      quantity: 2,
      unit: "oz",
    });
    expect(normalizeUsdaFood(find("orange juice", (f) => f.householdServingFullText === "8 OZA"))).toMatchObject({
      quantity: 8,
      unit: "fl oz",
    });
    expect(normalizeUsdaFood(find("peanut butter", (f) => f.householdServingFullText === "15 GRM"))).toMatchObject({
      quantity: 15,
      unit: "g",
    });
  });

  it("accepts a millilitre serving (whole milk 1 cup = 149 kcal, matching its label)", () => {
    const milk = normalizeUsdaFood(find("whole milk", (f) => f.householdServingFullText === "1 cup"))!;
    expect(milk).toMatchObject({ quantity: 1, unit: "cup" });
    expect(candidateTotals(milk).calories).toBe(149);
  });

  it("falls back for labels with no leading number ('Frosted Cheerios', 'with 1/2 cup skim milk')", () => {
    for (const label of ["Frosted Cheerios", "with 1/2 cup skim milk", "3/4 cup with 1/2 cup skim milk"]) {
      const candidate = normalizeUsdaFood(find("cheerios", (f) => f.householdServingFullText === label));
      expect(candidate).toMatchObject({ quantity: 100, unit: "g", basis: "per100g" });
    }
  });

  it("ignores a parenthetical after a fraction ('3/4 cup (20g) (age 1-3 years)')", () => {
    const candidate = normalizeUsdaFood(
      find("cheerios", (f) => (f.householdServingFullText ?? "").startsWith("3/4 cup (20g)")),
    );
    expect(candidate).toMatchObject({ quantity: 0.75, unit: "cup" });
  });
});

describe("usdaPortionsFromFood against real details responses", () => {
  it("Foundation: amount + measureUnit + modifier -> '1 cup, chopped' (RACC dropped)", () => {
    expect(usdaPortionsFromFood(details["747447"])).toEqual([{ quantity: 1, unit: "cup, chopped", gramWeight: 76 }]);
  });

  it("Foundation egg: the 'RACC' regulatory measure is dropped, the real egg portion kept", () => {
    expect(usdaPortionsFromFood(details["748967"])).toEqual([
      { quantity: 1, unit: "egg, whole without shell", gramWeight: 50.3 },
    ]);
  });

  it("SR Legacy: 'undetermined' measureUnit, words live in the modifier", () => {
    const portions = usdaPortionsFromFood(details["170379"]);
    expect(portions).toContainEqual({ quantity: 0.5, unit: "cup, chopped or diced", gramWeight: 44 });
    expect(portions).toContainEqual({ quantity: 1, unit: "stalk", gramWeight: 151 });
    expect(portions.every((p) => p.gramWeight > 0 && p.quantity > 0 && p.unit.length > 0)).toBe(true);
  });

  it("SR Legacy beverages: 8 fl oz = 240 g", () => {
    expect(usdaPortionsFromFood(details["171884"])).toEqual([{ quantity: 8, unit: "fl oz", gramWeight: 240 }]);
  });

  it("FNDDS: portionDescription is used, the numeric modifier code is never shown, 'Quantity not specified' dropped", () => {
    const portions = usdaPortionsFromFood(details["2709643"]);
    expect(portions).toEqual([
      { quantity: 1, unit: "cup", gramWeight: 90 },
      { quantity: 1, unit: "piece", gramWeight: 10 },
      { quantity: 1, unit: "floweret", gramWeight: 10 },
    ]);
    expect(JSON.stringify(portions)).not.toMatch(/90000|10205|quantity not specified/i);
  });

  it("a Branded food has no foodPortions, so no portions", () => {
    expect(usdaPortionsFromFood(details["2549992"])).toEqual([]);
  });
});

describe("usdaPortionsFromFood edge cases", () => {
  it("returns [] for non-objects and a missing/invalid foodPortions", () => {
    expect(usdaPortionsFromFood(null)).toEqual([]);
    expect(usdaPortionsFromFood("x")).toEqual([]);
    expect(usdaPortionsFromFood({})).toEqual([]);
    expect(usdaPortionsFromFood({ foodPortions: "nope" })).toEqual([]);
  });

  it("drops zero, negative and missing gram weights", () => {
    const raw = {
      foodPortions: [
        { amount: 1, gramWeight: 0, modifier: "cup" },
        { amount: 1, gramWeight: -5, modifier: "cup" },
        { amount: 1, modifier: "cup" },
        { amount: 1, gramWeight: 30, modifier: "slice" },
      ],
    };
    expect(usdaPortionsFromFood(raw)).toEqual([{ quantity: 1, unit: "slice", gramWeight: 30 }]);
  });

  it("drops a portion with only a numeric code and no readable words", () => {
    expect(usdaPortionsFromFood({ foodPortions: [{ gramWeight: 10, modifier: "60782" }] })).toEqual([]);
  });

  it("defaults a missing amount to 1, drops a non-positive one", () => {
    expect(usdaPortionsFromFood({ foodPortions: [{ gramWeight: 10, modifier: "slice" }] })).toEqual([
      { quantity: 1, unit: "slice", gramWeight: 10 },
    ]);
    expect(usdaPortionsFromFood({ foodPortions: [{ amount: 0, gramWeight: 10, modifier: "slice" }] })).toEqual([]);
  });

  it("orders by sequenceNumber and de-duplicates identical portions", () => {
    const raw = {
      foodPortions: [
        { amount: 1, gramWeight: 20, modifier: "b", sequenceNumber: 2 },
        { amount: 1, gramWeight: 10, modifier: "a", sequenceNumber: 1 },
        { amount: 1, gramWeight: 10, modifier: "a", sequenceNumber: 3 },
      ],
    };
    expect(usdaPortionsFromFood(raw).map((p) => p.unit)).toEqual(["a", "b"]);
  });
});

describe("candidateForUsdaPortion / candidateTotals / canOfferUsdaPortions", () => {
  const per100: FoodCandidate = {
    source: "usda",
    sourceId: "747447",
    name: "Broccoli, raw",
    quantity: 100,
    unit: "g",
    caloriesPerUnit: 0.31,
    proteinGPerUnit: 0.0257,
    basis: "per100g",
  };

  it("re-expresses the per-gram figures for a portion (76 g cup of broccoli)", () => {
    const cup = candidateForUsdaPortion(per100, { quantity: 1, unit: "cup, chopped", gramWeight: 76 });
    expect(cup).toMatchObject({ quantity: 1, unit: "cup, chopped", sourceId: "747447", name: "Broccoli, raw" });
    expect(candidateTotals(cup).calories).toBe(24); // 76 g x 0.31
    expect(cup.basis).toBeUndefined();
  });

  it("divides by the portion quantity so a multi-unit portion stays per single unit (8 fl oz = 240 g)", () => {
    const cola = { ...per100, caloriesPerUnit: 0.46 };
    const eight = candidateForUsdaPortion(cola, { quantity: 8, unit: "fl oz", gramWeight: 240 });
    expect(eight.caloriesPerUnit).toBeCloseTo(13.8, 6); // 110.4 kcal / 8
    expect(candidateTotals(eight).calories).toBe(110);
  });

  it("totals round calories to whole and protein to one decimal", () => {
    expect(candidateTotals(per100)).toEqual({ calories: 31, proteinG: 2.6 });
  });

  it("only a USDA per-100 g result with a numeric FDC id is offered portions", () => {
    expect(canOfferUsdaPortions(per100)).toBe(true);
    expect(canOfferUsdaPortions({ ...per100, basis: "per100ml" })).toBe(false);
    expect(canOfferUsdaPortions({ ...per100, basis: undefined })).toBe(false);
    expect(canOfferUsdaPortions({ ...per100, source: "openfoodfacts" })).toBe(false);
    expect(canOfferUsdaPortions({ ...per100, sourceId: "Some description" })).toBe(false);
  });
});
