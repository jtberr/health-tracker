import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { FoodLookupPanel } from "./FoodLookupPanel";
import type { FoodCandidate } from "@/lib/domain/lookup";

/**
 * Phase 6b: the result-row display fix (total for the stated quantity, "Per 100 g" label) and Part 2's
 * household-portion pick flow. `fetch` is stubbed -- these exercise the panel's own logic, not USDA.
 */

const broccoli: FoodCandidate = {
  source: "usda",
  sourceId: "747447",
  name: "Broccoli, raw",
  quantity: 100,
  unit: "g",
  caloriesPerUnit: 0.31,
  proteinGPerUnit: 0.0257,
  basis: "per100g",
};

const brandedCup: FoodCandidate = {
  source: "usda",
  sourceId: "2549992",
  name: "BROCCOLI",
  quantity: 1,
  unit: "cup",
  caloriesPerUnit: 20,
  proteinGPerUnit: 2,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let fetchMock: ReturnType<typeof vi.fn>;
let searchResults: FoodCandidate[];
let detailsResponse: () => Promise<Response>;

beforeEach(() => {
  searchResults = [broccoli];
  detailsResponse = async () => json({ portions: [] });
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/lookup/search")) return json({ candidates: searchResults });
    if (url.startsWith("/api/lookup/usda-food")) return detailsResponse();
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function searchFor(onPick: (c: FoodCandidate) => void) {
  render(<FoodLookupPanel onPick={onPick} />);
  fireEvent.click(screen.getByRole("button", { name: /Look up a food/ }));
  fireEvent.change(screen.getByLabelText("Search by description"), { target: { value: "broccoli" } });
  fireEvent.click(screen.getByRole("button", { name: "Search" }));
  await screen.findByText(searchResults[0].name);
}

describe("FoodLookupPanel result rows (Phase 6b Part 1)", () => {
  it("shows the TOTAL for the stated quantity, labelled 'Per 100 g' -- never the per-gram 0 kcal", async () => {
    await searchFor(vi.fn());
    expect(screen.getByText("Per 100 g — 31 kcal · 2.6 g protein")).toBeInTheDocument();
    expect(screen.queryByText(/0 kcal/)).not.toBeInTheDocument();
  });

  it("shows a real serving as quantity + unit with its total (1 cup = 20 kcal), no 'per 100 g' label", async () => {
    searchResults = [brandedCup];
    await searchFor(vi.fn());
    expect(screen.getByText("1 cup — 20 kcal · 2 g protein")).toBeInTheDocument();
    expect(screen.queryByText(/Per 100/)).not.toBeInTheDocument();
  });

  it("tells the user a portion comes next on a per-100 g USDA row, and only there", async () => {
    await searchFor(vi.fn());
    expect(screen.getByText(/Pick a portion next/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose portion" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use this" })).not.toBeInTheDocument();
  });

  it("keeps 'Use this' and no portion hint on a row with a real serving", async () => {
    searchResults = [brandedCup];
    await searchFor(vi.fn());
    expect(screen.queryByText(/Pick a portion next/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this" })).toBeInTheDocument();
  });
});

describe("FoodLookupPanel household portions (Phase 6b Part 2)", () => {
  it("expands a 100 g USDA result into a Portion select, household portions first, then 100 g", async () => {
    detailsResponse = async () =>
      json({
        portions: [
          { quantity: 1, unit: "cup, chopped", gramWeight: 76 },
          { quantity: 1, unit: "stalk", gramWeight: 151 },
        ],
      });
    const onPick = vi.fn();
    await searchFor(onPick);

    fireEvent.click(screen.getByRole("button", { name: "Choose portion" }));
    const select = await screen.findByLabelText("Portion");

    expect(fetchMock).toHaveBeenCalledWith("/api/lookup/usda-food?fdcId=747447", expect.anything());
    const options = within(select).getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["1 cup, chopped (76 g) — 24 kcal", "1 stalk (151 g) — 47 kcal", "100 g — 31 kcal"]);
    expect(onPick).not.toHaveBeenCalled(); // never auto-submits/auto-picks
  });

  it("'Use this portion' picks the chosen portion as a per-single-unit candidate", async () => {
    detailsResponse = async () => json({ portions: [{ quantity: 1, unit: "stalk", gramWeight: 151 }] });
    const onPick = vi.fn();
    await searchFor(onPick);
    fireEvent.click(screen.getByRole("button", { name: "Choose portion" }));
    await screen.findByLabelText("Portion");

    fireEvent.click(screen.getByRole("button", { name: "Use this portion" }));

    expect(onPick).toHaveBeenCalledTimes(1);
    const picked = onPick.mock.calls[0][0] as FoodCandidate;
    expect(picked).toMatchObject({ name: "Broccoli, raw", quantity: 1, unit: "stalk", sourceId: "747447" });
    expect(picked.caloriesPerUnit).toBeCloseTo(0.31 * 151, 6);
  });

  it("choosing the trailing '100 g' option picks today's 100 g candidate unchanged", async () => {
    detailsResponse = async () => json({ portions: [{ quantity: 1, unit: "stalk", gramWeight: 151 }] });
    const onPick = vi.fn();
    await searchFor(onPick);
    fireEvent.click(screen.getByRole("button", { name: "Choose portion" }));
    const select = await screen.findByLabelText("Portion");

    fireEvent.change(select, { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "Use this portion" }));

    expect(onPick).toHaveBeenCalledWith(broccoli);
  });

  it.each([
    ["no portions", async () => json({ portions: [] })],
    ["a 502", async () => json({ error: "provider_error" }, 502)],
    ["a 429", async () => json({ error: "rate_limited" }, 429)],
    ["a network failure", async () => Promise.reject(new TypeError("network"))],
    ["a malformed body", async () => json({ nope: true })],
  ])("falls back silently to the 100 g candidate on %s", async (_label, response) => {
    detailsResponse = response as () => Promise<Response>;
    const onPick = vi.fn();
    await searchFor(onPick);

    fireEvent.click(screen.getByRole("button", { name: "Choose portion" }));

    await waitFor(() => expect(onPick).toHaveBeenCalledWith(broccoli));
    expect(screen.queryByLabelText("Portion")).not.toBeInTheDocument();
    expect(screen.queryByText(/unavailable|couldn't/i)).not.toBeInTheDocument();
  });

  it("does not fetch details for a Branded serving, an Open Food Facts result, or a per-100 ml result", async () => {
    for (const candidate of [
      brandedCup,
      { ...broccoli, source: "openfoodfacts" as const, sourceId: "3017620422003" },
      { ...broccoli, unit: "ml", basis: "per100ml" as const },
    ]) {
      fetchMock.mockClear();
      searchResults = [candidate];
      const onPick = vi.fn();
      const { unmount } = render(<FoodLookupPanel onPick={onPick} />);
      fireEvent.click(screen.getByRole("button", { name: /Look up a food/ }));
      fireEvent.change(screen.getByLabelText("Search by description"), { target: { value: "x" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await screen.findByText(candidate.name);

      fireEvent.click(screen.getByRole("button", { name: "Use this" }));

      expect(onPick).toHaveBeenCalledWith(candidate);
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes("usda-food"))).toBe(false);
      unmount();
    }
  });
});

describe("FoodLookupPanel cancels a pending details pick (N-1)", () => {
  async function startPendingPick(onPick: (c: FoodCandidate) => void, portions: unknown[]) {
    let release: () => void = () => {};
    detailsResponse = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json({ portions }));
      });
    await searchFor(onPick);
    fireEvent.click(screen.getByRole("button", { name: "Choose portion" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith("/api/lookup/usda-food"))).toBe(true));
    return () => release();
  }

  async function settle() {
    await new Promise((r) => setTimeout(r, 20));
  }

  it("closing the panel while loading drops the late response (portions case)", async () => {
    const onPick = vi.fn();
    const release = await startPendingPick(onPick, [{ quantity: 1, unit: "cup", gramWeight: 76 }]);
    fireEvent.click(screen.getByRole("button", { name: /Look up a food/ }));
    release();
    await settle();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("closing the panel while loading drops the silent 100 g fallback too (no portions)", async () => {
    const onPick = vi.fn();
    const release = await startPendingPick(onPick, []);
    fireEvent.click(screen.getByRole("button", { name: /Look up a food/ }));
    release();
    await settle();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("switching to the Barcode tab while loading drops the late response", async () => {
    const onPick = vi.fn();
    const release = await startPendingPick(onPick, []);
    fireEvent.click(screen.getByRole("tab", { name: "Barcode" }));
    release();
    await settle();
    expect(onPick).not.toHaveBeenCalled();
  });

  it("unmounting while loading drops the late response", async () => {
    const onPick = vi.fn();
    const release = await startPendingPick(onPick, []);
    cleanup();
    release();
    await settle();
    expect(onPick).not.toHaveBeenCalled();
  });
});
