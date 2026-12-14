import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { createConfirmedTestUser, deleteTestUser, type TestUser } from "./helpers/test-users";
import { createUserClient } from "./helpers/user-client";
import type { FoodCandidate } from "../src/lib/domain/lookup";

/**
 * QA-REVIEWER independent Phase 6b acceptance suite ("USDA search results all come back as 100 g").
 * Written from docs/architecture/food-weight-tracker.md §8 "Phase 6b" (incl. its as-built note) and
 * ai-context/DECISIONS.md "USDA 'always 100 g'..." / "Phase 6b as built..." -- not from the
 * implementation. Expected numbers come from the spec's own formulas (row = quantity x per-unit;
 * portion per-unit = per100 x gramWeight / 100 / quantity) and the captured fixture data.
 *
 * Two blocks:
 *  1. "browser-mocked proxy" -- /api/lookup/search and /api/lookup/usda-food are mocked with
 *     page.route. Runs in any normal full e2e run.
 *  2. "real route, mock USDA upstream" -- drives the REAL Route Handlers + normalizer + portion
 *     extraction against a local HTTP server serving the captured real USDA responses in
 *     src/lib/domain/__fixtures__/. Needs the dev server started with the env seams pointed at it:
 *       QA6B_MOCK_USDA_PORT=59876 USDA_FDC_API_KEY=qa-mock-key
 *       USDA_SEARCH_URL=http://127.0.0.1:59876/search USDA_FOOD_URL=http://127.0.0.1:59876/food
 *       npx playwright test e2e/phase6b-acceptance.spec.ts --workers=1
 *     (with no dev server already on :3000, so Playwright starts one with that env). Skipped otherwise.
 *
 * Locators use { exact: true } throughout: "Use this" is a substring of "Use this portion", and this
 * repo has a long documented history of getByLabel/getByRole substring collisions.
 */

async function logIn(page: Page, user: TestUser) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page).toHaveURL("/food");
}

async function searchFor(page: Page, query: string) {
  await page.getByRole("button", { name: "Look up a food (barcode or search)", exact: true }).click();
  await page.getByLabel("Search by description", { exact: true }).fill(query);
  await page.getByRole("button", { name: "Search", exact: true }).click();
}

function resultRow(page: Page, text: string) {
  return page.locator("li").filter({ hasText: text });
}

async function useRow(page: Page, rowText: string) {
  // Per-100 g USDA rows say "Choose portion" (2026-12-14); every other row still says "Use this".
  await resultRow(page, rowText).getByRole("button", { name: /^(Use this|Choose portion)$/ }).click();
}

async function optionTexts(page: Page): Promise<string[]> {
  const select = page.getByLabel("Portion", { exact: true });
  await expect(select).toBeVisible();
  const texts = await select.locator("option").allTextContents();
  return texts.map((t) => t.replace(/\s+/g, " ").trim());
}

async function expectFields(
  page: Page,
  f: { name: string; quantity: string; unit: string; calories: string; protein: string },
) {
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(f.name);
  await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue(f.quantity);
  await expect(page.getByLabel("Unit (optional)", { exact: true })).toHaveValue(f.unit);
  await expect(page.getByLabel("Calories per unit", { exact: true })).toHaveValue(f.calories);
  await expect(page.getByLabel("Protein per unit (g)", { exact: true })).toHaveValue(f.protein);
}

async function entriesFor(user: TestUser) {
  const client = await createUserClient(user);
  const { data, error } = await client.from("food_entries").select("*");
  if (error) throw new Error("food_entries read failed: " + error.message);
  return data ?? [];
}

/** Every browser request to the details proxy, so "no details call" can be asserted. */
function trackDetailsCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/lookup/usda-food")) calls.push(req.url());
  });
  return calls;
}

// ---------------------------------------------------------------------------------------------------
// Block 1: browser-mocked proxy
// ---------------------------------------------------------------------------------------------------

// 31 kcal / 2.57 g protein per 100 g (Foundation broccoli), stored per gram per the spec.
const GENERIC: FoodCandidate = {
  source: "usda",
  sourceId: "747447",
  name: "QA Broccoli raw",
  quantity: 100,
  unit: "g",
  caloriesPerUnit: 0.31,
  proteinGPerUnit: 0.0257,
  basis: "per100g",
};
// A Branded record that took the real-serving branch: 1 cup = 85 g of 24 kcal / 2.35 g per 100 g.
const BRANDED: FoodCandidate = {
  source: "usda",
  sourceId: "2549992",
  name: "QA Branded Broccoli",
  quantity: 1,
  unit: "cup",
  caloriesPerUnit: 20.4,
  proteinGPerUnit: 1.9975,
};
// A Branded ml record whose household label didn't parse: per 100 ml.
const PER_ML: FoodCandidate = {
  source: "usda",
  sourceId: "2642521",
  name: "QA Whole Milk",
  quantity: 100,
  unit: "ml",
  caloriesPerUnit: 0.62,
  proteinGPerUnit: 0.0333,
  basis: "per100ml",
};
const PORTIONS = {
  portions: [
    { quantity: 1, unit: "cup, chopped", gramWeight: 76 },
    { quantity: 0.5, unit: "cup", gramWeight: 44 },
  ],
};
const FALLBACK_FIELDS = { name: "QA Broccoli raw", quantity: "100", unit: "g", calories: "0.31", protein: "0.03" };

async function mockSearch(page: Page, candidates: FoodCandidate[]) {
  await page.route("**/api/lookup/search**", (route) => route.fulfill({ json: { candidates } }));
}

async function mockDetails(page: Page, handler: (route: Route) => void | Promise<void>) {
  await page.route("**/api/lookup/usda-food**", handler);
}

test.describe("Phase6b QA (browser-mocked proxy): result rows and portion picker", () => {
  let user: TestUser;
  test.beforeEach(async ({ page }) => {
    user = await createConfirmedTestUser();
    await logIn(page, user);
  });
  test.afterEach(async () => {
    await deleteTestUser(user.id);
  });

  test("rows show the TOTAL for the stated quantity, and 'Per 100 g' / 'Per 100 ml' plainly", async ({ page }) => {
    await mockSearch(page, [GENERIC, BRANDED, PER_ML]);
    await searchFor(page, "broccoli");

    await expect(resultRow(page, "QA Broccoli raw")).toContainText("Per 100 g — 31 kcal · 2.6 g protein");
    await expect(resultRow(page, "QA Branded Broccoli")).toContainText("1 cup — 20 kcal · 2 g protein");
    await expect(resultRow(page, "QA Whole Milk")).toContainText("Per 100 ml — 62 kcal · 3.3 g protein");
    // The old bug: a per-gram figure printed beside "100 g" (e.g. "100 g — 0 kcal").
    await expect(page.getByText(/— 0 kcal/)).toHaveCount(0);
  });

  test("a USDA per-100 g pick opens a Portion select; the chosen portion prefills correct values; nothing auto-submits", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, (route) => route.fulfill({ json: PORTIONS }));
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");

    // Household portions first (first preselected), then "100 g". 0.31 x 76 = 23.56 -> 24; 0.31 x 44 = 13.64 -> 14.
    expect(await optionTexts(page)).toEqual([
      "1 cup, chopped (76 g) — 24 kcal",
      "0.5 cup (44 g) — 14 kcal",
      "100 g — 31 kcal",
    ]);
    const select = page.getByLabel("Portion", { exact: true });
    await expect(select).toHaveValue("0");
    expect(calls).toHaveLength(1);
    const callUrl = new URL(calls[0]);
    expect([...callUrl.searchParams.keys()]).toEqual(["fdcId"]);
    expect(callUrl.searchParams.get("fdcId")).toBe("747447");

    // Nothing is filled until the user chooses.
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("");

    await select.selectOption({ index: 1 });
    await page.getByRole("button", { name: "Use this portion", exact: true }).click();

    // per-unit = per100 x gramWeight / 100 / quantity: 31 x 44 / 100 / 0.5 = 27.28 ; 2.57 x 44 / 100 / 0.5 = 2.2616.
    await expectFields(page, { name: "QA Broccoli raw", quantity: "0.5", unit: "cup", calories: "27.28", protein: "2.26" });
    await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
    expect(await entriesFor(user)).toHaveLength(0); // prefill only, never auto-submit

    await page.getByRole("button", { name: "Add entry", exact: true }).click();
    await expect.poll(async () => (await entriesFor(user)).length).toBe(1);
    const [row] = await entriesFor(user);
    expect(Number(row.quantity)).toBe(0.5);
    expect(row.unit).toBe("cup");
    expect(row.calories).toBe(14); // round(0.5 x 27.28 = 13.64)
    expect(Number(row.protein_g)).toBeCloseTo(1.13, 2);
  });

  test("the first household portion is the default and works without touching the select", async ({ page }) => {
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, (route) => route.fulfill({ json: PORTIONS }));
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await page.getByRole("button", { name: "Use this portion", exact: true }).click();
    // 0.31 x 76 = 23.56 ; 0.0257 x 76 = 1.9532
    await expectFields(page, { name: "QA Broccoli raw", quantity: "1", unit: "cup, chopped", calories: "23.56", protein: "1.95" });
  });

  test("the '100 g' option still works from the Portion select", async ({ page }) => {
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, (route) => route.fulfill({ json: PORTIONS }));
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await expect(page.getByLabel("Portion", { exact: true })).toBeVisible();
    await page.getByLabel("Portion", { exact: true }).selectOption({ label: "100 g — 31 kcal" });
    await page.getByRole("button", { name: "Use this portion", exact: true }).click();
    await expectFields(page, FALLBACK_FIELDS);

    await page.getByRole("button", { name: "Add entry", exact: true }).click();
    await expect.poll(async () => (await entriesFor(user)).length).toBe(1);
    const [row] = await entriesFor(user);
    expect(row.calories).toBe(31);
  });

  const failures: Array<[string, (route: Route) => Promise<void>]> = [
    ["502", (route) => route.fulfill({ status: 502, json: { error: "provider_error" } })],
    ["429", (route) => route.fulfill({ status: 429, json: { error: "rate_limited" } })],
    ["401", (route) => route.fulfill({ status: 401, json: { error: "unauthenticated" } })],
    ["empty portions", (route) => route.fulfill({ json: { portions: [] } })],
    ["malformed body", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{not json" })],
    ["network abort", (route) => route.abort("failed")],
  ];
  for (const [label, handler] of failures) {
    test(`details failure (${label}) silently falls back to the 100 g prefill`, async ({ page }) => {
      await mockSearch(page, [GENERIC]);
      await mockDetails(page, handler);
      await searchFor(page, "broccoli");
      await useRow(page, "QA Broccoli raw");

      await expectFields(page, FALLBACK_FIELDS);
      await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
      await expect(page.getByText(/unavailable|try again|went wrong|sign in again/i)).toHaveCount(0);
      expect(await entriesFor(user)).toHaveLength(0);
    });
  }

  test("details timeout (client 10 s abort) silently falls back to the 100 g prefill", async ({ page }) => {
    test.setTimeout(45_000);
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, async (route) => {
      await new Promise((r) => setTimeout(r, 15_000));
      await route.fulfill({ json: PORTIONS }).catch(() => undefined);
    });
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await expect(resultRow(page, "QA Broccoli raw").getByRole("button", { name: "Loading…", exact: true })).toBeVisible();

    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("QA Broccoli raw", { timeout: 14_000 });
    await expectFields(page, FALLBACK_FIELDS);
    await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
    expect(await entriesFor(user)).toHaveLength(0);
  });

  test("no details call for a Branded (real-serving) result -- picked directly", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    await mockSearch(page, [BRANDED]);
    await searchFor(page, "broccoli");
    await useRow(page, "QA Branded Broccoli");
    await expectFields(page, { name: "QA Branded Broccoli", quantity: "1", unit: "cup", calories: "20.4", protein: "2" });
    expect(calls).toHaveLength(0);
  });

  test("no details call for a per-100 ml result -- picked directly as 100 ml", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    await mockSearch(page, [PER_ML]);
    await searchFor(page, "milk");
    await useRow(page, "QA Whole Milk");
    await expectFields(page, { name: "QA Whole Milk", quantity: "100", unit: "ml", calories: "0.62", protein: "0.03" });
    expect(calls).toHaveLength(0);
  });

  test("no details call for an Open Food Facts result, even a per-100 g one", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    const off: FoodCandidate = {
      source: "openfoodfacts",
      sourceId: "3017620422003",
      name: "QA Hazelnut Spread",
      quantity: 100,
      unit: "g",
      caloriesPerUnit: 5.39,
      proteinGPerUnit: 0.063,
      basis: "per100g",
    };
    await page.route("**/api/lookup/barcode**", (route) => route.fulfill({ json: { candidate: off } }));
    await page.getByRole("button", { name: "Look up a food (barcode or search)", exact: true }).click();
    await page.getByRole("tab", { name: "Barcode", exact: true }).click();
    await page.getByLabel("Barcode (UPC/EAN)", { exact: true }).fill("3017620422003");
    await page.getByRole("button", { name: "Look up", exact: true }).click();
    await expect(resultRow(page, "QA Hazelnut Spread")).toContainText("Per 100 g — 539 kcal · 6.3 g protein");
    await useRow(page, "QA Hazelnut Spread");
    await expectFields(page, { name: "QA Hazelnut Spread", quantity: "100", unit: "g", calories: "5.39", protein: "0.06" });
    expect(calls).toHaveLength(0);
  });

  test("a USDA result whose id is not numeric never triggers a details call", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    await mockSearch(page, [{ ...GENERIC, sourceId: "QA Broccoli raw" }]);
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await expectFields(page, FALLBACK_FIELDS);
    expect(calls).toHaveLength(0);
  });

  test("searching again while a details call is in flight discards the late response", async ({ page }) => {
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, async (route) => {
      await new Promise((r) => setTimeout(r, 2_000));
      await route.fulfill({ json: PORTIONS }).catch(() => undefined);
    });
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.waitForTimeout(3_000);
    await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("");
  });

  test("a details response landing after the panel is closed does not overwrite values the user typed", async ({ page }) => {
    await mockSearch(page, [GENERIC]);
    await mockDetails(page, async (route) => {
      await new Promise((r) => setTimeout(r, 2_000));
      await route.fulfill({ json: { portions: [] } }).catch(() => undefined);
    });
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await page.getByRole("button", { name: "Look up a food (barcode or search)", exact: true }).click(); // close
    await page.getByLabel("Name", { exact: true }).fill("Typed by hand");
    await page.waitForTimeout(3_000);
    // N-1 fixed 2026-12-08: closing the panel invalidates the pending pick, so the late response is dropped.
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Typed by hand");
  });

  test("the portion picker works inside MealItemForm on /meals too (shared FoodLookupPanel)", async ({ page }) => {
    const client = await createUserClient(user);
    const { data: meal, error } = await client
      .from("meals")
      .insert({ user_id: user.id, name: "QA6b Meal" })
      .select()
      .single();
    if (error) throw new Error(error.message);
    const itemsOf = async () => ((await client.from("meal_items").select("*").eq("meal_id", meal.id)).data ?? []);

    await mockSearch(page, [GENERIC]);
    await mockDetails(page, (route) => route.fulfill({ json: PORTIONS }));
    await page.goto("/meals");
    await page.getByRole("button", { name: "+ Add item", exact: true }).click();
    await searchFor(page, "broccoli");
    await useRow(page, "QA Broccoli raw");
    await page.getByRole("button", { name: "Use this portion", exact: true }).click();
    await expectFields(page, { name: "QA Broccoli raw", quantity: "1", unit: "cup, chopped", calories: "23.56", protein: "1.95" });

    expect(await itemsOf()).toHaveLength(0);
    await page.getByRole("button", { name: "Add item", exact: true }).click();
    await expect.poll(async () => (await itemsOf()).length).toBe(1);
    const [item] = await itemsOf();
    expect(item.unit).toBe("cup, chopped");
    expect(item.calories).toBe(24);
  });
});

// ---------------------------------------------------------------------------------------------------
// Block 2: real Route Handlers against a local mock USDA serving the captured real responses
// ---------------------------------------------------------------------------------------------------

const MOCK_PORT = process.env.QA6B_MOCK_USDA_PORT ? Number(process.env.QA6B_MOCK_USDA_PORT) : null;
const FIXTURES = path.resolve(__dirname, "../src/lib/domain/__fixtures__");

type Logged = { url: string; headers: http.IncomingHttpHeaders };

test.describe("Phase6b QA (real route, mock USDA upstream with captured data)", () => {
  test.skip(MOCK_PORT === null, "needs QA6B_MOCK_USDA_PORT + USDA_SEARCH_URL/USDA_FOOD_URL on the dev server");

  const log: Logged[] = [];
  let server: http.Server | null = null;

  const generic = (fdcId: number, description: string) => ({
    fdcId,
    description,
    dataType: "Foundation",
    foodNutrients: [
      { nutrientId: 1008, nutrientName: "Energy", unitName: "KCAL", value: 50 },
      { nutrientId: 1003, nutrientName: "Protein", unitName: "G", value: 2 },
    ],
  });
  const QA_FAIL = [
    generic(900001, "QA Upstream 500"),
    generic(900002, "QA Upstream 404"),
    generic(900003, "QA Upstream Hang"),
    generic(900004, "QA Upstream Empty"),
  ];

  test.beforeAll(async () => {
    if (MOCK_PORT === null) return;
    const search = JSON.parse(fs.readFileSync(path.join(FIXTURES, "usda-search.json"), "utf8")) as Record<string, unknown[]>;
    const details = JSON.parse(fs.readFileSync(path.join(FIXTURES, "usda-details.json"), "utf8")) as Record<string, unknown>;
    server = http.createServer((req, res) => {
      log.push({ url: req.url ?? "", headers: req.headers });
      const url = new URL(req.url ?? "/", "http://mock");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/search") {
        const q = url.searchParams.get("query") ?? "";
        return send(200, { foods: q === "qa-fail" ? QA_FAIL : (search[q] ?? []) });
      }
      const m = /^\/food\/(\d+)$/.exec(url.pathname);
      if (m) {
        const id = m[1];
        if (id === "900001") return send(500, { error: "boom" });
        if (id === "900002") return send(404, { error: "not found" });
        if (id === "900003") return; // never answers -- the server-side 10 s timeout must fire
        if (id === "900004") return send(200, { fdcId: 900004, foodPortions: [] });
        return details[id] ? send(200, details[id]) : send(404, {});
      }
      send(404, {});
    });
    await new Promise<void>((r) => server!.listen(MOCK_PORT, "127.0.0.1", () => r()));
  });
  test.afterAll(async () => {
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));
  });

  let user: TestUser;
  test.beforeEach(async ({ page }) => {
    log.length = 0;
    user = await createConfirmedTestUser();
    await logIn(page, user);
  });
  test.afterEach(async () => {
    await deleteTestUser(user.id);
  });

  const foodCalls = () => log.filter((l) => l.url.startsWith("/food/"));

  test("captured 'broccoli' search: every row shows its real total; generic foods read 'Per 100 g'", async ({ page }) => {
    await searchFor(page, "broccoli");
    // Foundation 31 kcal / 2.57 g; SR Legacy 34 / 2.82; FNDDS 39 / 2.57 -- per 100 g, no serving fields.
    await expect(page.getByText("Per 100 g — 31 kcal · 2.6 g protein")).toHaveCount(1);
    await expect(page.getByText("Per 100 g — 34 kcal · 2.8 g protein")).toHaveCount(1);
    await expect(page.getByText("Per 100 g — 39 kcal · 2.6 g protein")).toHaveCount(1);
    // Branded "1 cup", 85 GRM: 24 x 0.85 = 20.4 kcal; 2.35 x 0.85 = 2.0 g.
    await expect(page.getByText("1 cup — 20 kcal · 2 g protein")).toHaveCount(1);
    // Branded "3 ONZ", 85 g: 29 x 0.85 = 24.65 -> 25; 3.53 x 0.85 = 3.0.
    await expect(page.getByText("3 oz — 25 kcal · 3 g protein")).toHaveCount(1);
    // Branded "2/3 cup", 85 g -- the fraction now parses instead of falling back to 100 g.
    await expect(page.getByText(/^0\.667 cup — 25 kcal/)).toHaveCount(1);
    expect(foodCalls()).toHaveLength(0); // search alone never fetches details
  });

  test("captured whole milk: ml / MLT servings are scaled, not dropped to 100 g", async ({ page }) => {
    await searchFor(page, "whole milk");
    // 62 kcal / 3.33 g per 100 ml x 2.4 -> 149 kcal, 8 g.
    await expect(page.getByText("1 cup — 149 kcal · 8 g protein").first()).toBeVisible();
    await expect(page.getByText(/Per 100 (g|ml) —/)).toHaveCount(0);
  });

  test("Foundation pick: real details route -> RACC dropped; only id + key leave the server", async ({ page }) => {
    await searchFor(page, "broccoli");
    await useRow(page, "Per 100 g — 31 kcal");
    expect(await optionTexts(page)).toEqual(["1 cup, chopped (76 g) — 24 kcal", "100 g — 31 kcal"]);

    const calls = foodCalls();
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0].url, "http://mock");
    expect(u.pathname).toBe("/food/747447");
    expect([...u.searchParams.keys()]).toEqual(["api_key"]);
    expect(u.searchParams.get("api_key")).toBe(process.env.USDA_FDC_API_KEY);
    expect(calls[0].headers.cookie).toBeUndefined();
    expect(calls[0].headers.authorization).toBeUndefined();
    const raw = JSON.stringify(calls[0]);
    expect(raw).not.toContain(user.email);
    expect(raw).not.toContain(user.id);

    await page.getByRole("button", { name: "Use this portion", exact: true }).click();
    await expectFields(page, { name: "Broccoli, raw", quantity: "1", unit: "cup, chopped", calories: "23.56", protein: "1.95" });
  });

  test("SR Legacy pick: 'undetermined' unit uses the modifier, ordered by sequenceNumber, 100 g last", async ({ page }) => {
    await searchFor(page, "broccoli");
    await useRow(page, "Per 100 g — 34 kcal");
    const opts = await optionTexts(page);
    expect(opts).toEqual([
      "1 cup chopped (91 g) — 31 kcal",
      "1 bunch (608 g) — 207 kcal",
      '1 spear (about 5" long) (31 g) — 11 kcal',
      "1 stalk (151 g) — 51 kcal",
      "0.5 cup, chopped or diced (44 g) — 15 kcal",
      "1 nlea serving (148 g) — 50 kcal",
      "100 g — 34 kcal",
    ]);
    expect(opts.join("|")).not.toMatch(/undetermined/i);
    await page.getByLabel("Portion", { exact: true }).selectOption({ label: "0.5 cup, chopped or diced (44 g) — 15 kcal" });
    await page.getByRole("button", { name: "Use this portion", exact: true }).click();
    // 34 x 44 / 100 / 0.5 = 29.92 ; 2.82 x 44 / 100 / 0.5 = 2.4816
    await expectFields(page, { name: "Broccoli, raw", quantity: "0.5", unit: "cup, chopped or diced", calories: "29.92", protein: "2.48" });
  });

  test("FNDDS pick: portionDescription used; 'Quantity not specified' and numeric codes never shown", async ({ page }) => {
    await searchFor(page, "broccoli");
    await useRow(page, "Per 100 g — 39 kcal");
    const opts = await optionTexts(page);
    expect(opts).toEqual([
      "1 cup (90 g) — 35 kcal",
      "1 piece (10 g) — 4 kcal",
      "1 floweret (10 g) — 4 kcal",
      "100 g — 39 kcal",
    ]);
    for (const code of ["10205", "61667", "60782", "90000"]) expect(opts.join("|")).not.toContain(code);
    expect(opts.join("|")).not.toMatch(/not specified/i);
  });

  test("Branded pick through the real search makes NO details request (browser or upstream)", async ({ page }) => {
    const calls = trackDetailsCalls(page);
    await searchFor(page, "broccoli");
    await useRow(page, "1 cup — 20 kcal");
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("BROCCOLI");
    await expect(page.getByLabel("Unit (optional)", { exact: true })).toHaveValue("cup");
    expect(calls).toHaveLength(0);
    expect(foodCalls()).toHaveLength(0);
  });

  for (const [name, desc] of [
    ["upstream 500 (route 502)", "QA Upstream 500"],
    ["upstream 404 (route 200, empty)", "QA Upstream 404"],
    ["upstream empty foodPortions", "QA Upstream Empty"],
  ] as const) {
    test(`real route: ${name} -> silent 100 g fallback`, async ({ page }) => {
      await searchFor(page, "qa-fail");
      await useRow(page, desc);
      await expectFields(page, { name: desc, quantity: "100", unit: "g", calories: "0.5", protein: "0.02" });
      await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
      await expect(page.getByText(/unavailable|went wrong/i)).toHaveCount(0);
      expect(await entriesFor(user)).toHaveLength(0);
    });
  }

  test("real route: upstream that never answers -> timeout -> silent 100 g fallback", async ({ page }) => {
    test.setTimeout(45_000);
    await searchFor(page, "qa-fail");
    await useRow(page, "QA Upstream Hang");
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("QA Upstream Hang", { timeout: 15_000 });
    await expect(page.getByLabel("Portion", { exact: true })).toHaveCount(0);
  });

  test("route: 401 for an unauthenticated caller, before any upstream request", async ({ playwright, baseURL }) => {
    const anon = await playwright.request.newContext({ baseURL });
    const res = await anon.get("/api/lookup/usda-food?fdcId=747447");
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthenticated" });
    expect(foodCalls()).toHaveLength(0);
    await anon.dispose();
  });

  test("route: fdcId validated as ASCII digits before it reaches the URL path (no upstream request)", async ({ page }) => {
    const bad = [
      "",
      "../search",
      "..%2Fsearch",
      "747447/../../search",
      "747447?x=1",
      "747447#x",
      "1e5",
      "0x10",
      "-1",
      "１２３", // full-width digits
      "٧٤٧", // Arabic-Indic digits
      "1234567890123", // 13 digits
      " 747447 x",
      "747447\u0000",
    ];
    for (const id of bad) {
      const res = await page.request.get(`/api/lookup/usda-food?fdcId=${encodeURIComponent(id)}`);
      expect(res.status(), `fdcId=${JSON.stringify(id)}`).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_fdc_id" });
    }
    expect(foodCalls()).toHaveLength(0);
    // A duplicated param can't smuggle the second value into the path.
    const dup = await page.request.get("/api/lookup/usda-food?fdcId=747447&fdcId=../x");
    expect([200, 400]).toContain(dup.status());
    for (const l of foodCalls()) expect(new URL(l.url, "http://mock").pathname).toMatch(/^\/food\/\d+$/);
  });

  test("route: the USDA key never appears in any response body or header; only portions come back", async ({ page }) => {
    const key = process.env.USDA_FDC_API_KEY as string;
    for (const id of ["747447", "abc", "900001", "2549992"]) {
      const res = await page.request.get(`/api/lookup/usda-food?fdcId=${id}`);
      const body = await res.text();
      expect(body).not.toContain(key);
      expect(body).not.toContain("api_key");
      for (const [h, v] of Object.entries(res.headers())) expect(`${h}:${v}`).not.toContain(key);
    }
    const ok = await page.request.get("/api/lookup/usda-food?fdcId=747447");
    expect(await ok.json()).toEqual({ portions: [{ quantity: 1, unit: "cup, chopped", gramWeight: 76 }] });
  });

  test("rate limit: 30 searches exhaust the bucket that /usda-food also draws from", async ({ page }) => {
    for (let i = 0; i < 30; i++) {
      expect((await page.request.get("/api/lookup/search?query=egg")).status()).toBe(200);
    }
    const before = foodCalls().length;
    const limited = await page.request.get("/api/lookup/usda-food?fdcId=747447");
    expect(limited.status()).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(foodCalls().length).toBe(before);
  });

  test("rate limit: 30 details calls exhaust the bucket that /search also draws from", async ({ page }) => {
    for (let i = 0; i < 30; i++) {
      expect((await page.request.get("/api/lookup/usda-food?fdcId=747447")).status()).toBe(200);
    }
    expect((await page.request.get("/api/lookup/search?query=egg")).status()).toBe(429);
  });
});
