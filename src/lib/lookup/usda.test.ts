import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Unit tests for the USDA FoodData Central server adapter, covering the two qa-reviewer fixes
 * applied directly to this file:
 * - N-1: every outbound fetch carries an AbortSignal-based timeout.
 * - N-3: the search URL is read from `USDA_SEARCH_URL` (falling back to the real default), giving
 *   a test/CI seam to redirect the outbound call without stubbing global `fetch`.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  fetchSpy = vi.fn().mockResolvedValue(jsonResponse({ foods: [] }));
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("searchUsdaFoods", () => {
  it("passes an AbortSignal on every outbound call (N-1)", async () => {
    const { searchUsdaFoods } = await import("./usda");
    await searchUsdaFoods("chicken", "test-key");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("uses the real default search URL when USDA_SEARCH_URL is unset", async () => {
    const { searchUsdaFoods } = await import("./usda");
    await searchUsdaFoods("chicken", "test-key");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    expect(new URL(String(url)).host).toBe("api.nal.usda.gov");
  });

  it("falls back to the defaults when the override vars are empty or whitespace (blank .env.example lines)", async () => {
    vi.stubEnv("USDA_SEARCH_URL", "");
    vi.stubEnv("USDA_FOOD_URL", "   ");
    const { searchUsdaFoods, fetchUsdaFoodDetails } = await import("./usda");
    await searchUsdaFoods("chicken", "test-key");
    await fetchUsdaFoodDetails("747447", "test-key");

    const [searchUrl] = fetchSpy.mock.calls[0] as [string];
    const [foodUrl] = fetchSpy.mock.calls[1] as [string];
    expect(new URL(String(searchUrl)).pathname).toBe("/fdc/v1/foods/search");
    expect(new URL(String(foodUrl)).pathname).toBe("/fdc/v1/food/747447");
  });

  it("honors USDA_SEARCH_URL as a test/CI injection seam (N-3)", async () => {
    vi.stubEnv("USDA_SEARCH_URL", "http://127.0.0.1:9999/mock-usda");
    const { searchUsdaFoods } = await import("./usda");
    await searchUsdaFoods("chicken", "test-key");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    const outbound = new URL(String(url));
    expect(outbound.host).toBe("127.0.0.1:9999");
    expect(outbound.pathname).toBe("/mock-usda");
    // Query params are still appended on top of the overridden base URL.
    expect(outbound.searchParams.get("query")).toBe("chicken");
  });

  it("treats an aborted/rejected fetch as an ordinary transport failure", async () => {
    fetchSpy.mockRejectedValue(new DOMException("The operation was aborted.", "AbortError"));
    const { searchUsdaFoods } = await import("./usda");

    const result = await searchUsdaFoods("chicken", "test-key");
    expect(result).toEqual({ ok: false });
  });
});

describe("fetchUsdaFoodDetails (Phase 6b)", () => {
  it("calls the details URL with the id in the path, the key as a param, and an AbortSignal", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({ fdcId: 747447, foodPortions: [] }));
    const { fetchUsdaFoodDetails } = await import("./usda");

    const result = await fetchUsdaFoodDetails("747447", "test-key");

    expect(result).toEqual({ ok: true, food: { fdcId: 747447, foodPortions: [] } });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    const outbound = new URL(String(url));
    expect(outbound.host).toBe("api.nal.usda.gov");
    expect(outbound.pathname).toBe("/fdc/v1/food/747447");
    expect(outbound.searchParams.get("api_key")).toBe("test-key");
    // Nothing but the key is sent -- no user identity of any kind.
    expect([...outbound.searchParams.keys()]).toEqual(["api_key"]);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("honors USDA_FOOD_URL as an injection seam", async () => {
    vi.stubEnv("USDA_FOOD_URL", "http://127.0.0.1:9999/mock-food/");
    const { fetchUsdaFoodDetails } = await import("./usda");
    await fetchUsdaFoodDetails("42", "test-key");

    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit | undefined];
    expect(new URL(String(url)).host).toBe("127.0.0.1:9999");
    expect(new URL(String(url)).pathname).toBe("/mock-food/42");
  });

  it("reports a genuine 404 as ok with no food, not a failure", async () => {
    fetchSpy.mockResolvedValue(jsonResponse({}, 404));
    const { fetchUsdaFoodDetails } = await import("./usda");
    expect(await fetchUsdaFoodDetails("1", "test-key")).toEqual({ ok: true, food: null });
  });

  it("treats a 5xx, a rejected fetch and an unparseable body as failures", async () => {
    const { fetchUsdaFoodDetails } = await import("./usda");

    fetchSpy.mockResolvedValue(jsonResponse({}, 500));
    expect(await fetchUsdaFoodDetails("1", "test-key")).toEqual({ ok: false });

    fetchSpy.mockRejectedValue(new DOMException("The operation was aborted.", "AbortError"));
    expect(await fetchUsdaFoodDetails("1", "test-key")).toEqual({ ok: false });

    fetchSpy.mockResolvedValue(new Response("not json", { status: 200 }));
    expect(await fetchUsdaFoodDetails("1", "test-key")).toEqual({ ok: false });
  });
});
