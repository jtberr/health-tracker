import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetLookupRateLimitForTests, isWithinLookupRateLimit } from "@/lib/lookup/rate-limit";
import detailsFixture from "@/lib/domain/__fixtures__/usda-details.json";

const getUser = vi.fn();
const fetchUsdaFoodDetails = vi.fn();
const searchUsdaFoods = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser },
  })),
}));

vi.mock("@/lib/lookup/usda", () => ({
  fetchUsdaFoodDetails,
  searchUsdaFoods,
}));

function makeRequest(url: string): Request {
  return new Request(url);
}

const URL_OK = "http://localhost/api/lookup/usda-food?fdcId=747447";

describe("GET /api/lookup/usda-food (Phase 6b Part 2)", () => {
  const originalApiKey = process.env.USDA_FDC_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetLookupRateLimitForTests();
    getUser.mockResolvedValue({ data: { user: { id: "user-1" } } });
    process.env.USDA_FDC_API_KEY = "test-key";
  });

  afterEach(() => {
    process.env.USDA_FDC_API_KEY = originalApiKey;
    _resetLookupRateLimitForTests();
  });

  it("401s without a session, before the provider is called or the rate limit is touched", async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    const { GET } = await import("./route");

    const response = await GET(makeRequest(URL_OK));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthenticated" });
    expect(fetchUsdaFoodDetails).not.toHaveBeenCalled();
  });

  it("400s on a missing, non-numeric or path-injecting fdcId, without calling USDA", async () => {
    const { GET } = await import("./route");
    for (const bad of ["", "abc", "123abc", "../search", "12 34", "1234567890123", "-5", "1.5"]) {
      const response = await GET(
        makeRequest(`http://localhost/api/lookup/usda-food?fdcId=${encodeURIComponent(bad)}`),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_fdc_id" });
    }
    expect((await GET(makeRequest("http://localhost/api/lookup/usda-food"))).status).toBe(400);
    expect(fetchUsdaFoodDetails).not.toHaveBeenCalled();
  });

  it("502s when the USDA key isn't configured, without calling USDA", async () => {
    delete process.env.USDA_FDC_API_KEY;
    const { GET } = await import("./route");

    const response = await GET(makeRequest(URL_OK));

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "provider_error" });
    expect(fetchUsdaFoodDetails).not.toHaveBeenCalled();
  });

  it("502s when USDA can't be reached or errors", async () => {
    fetchUsdaFoodDetails.mockResolvedValue({ ok: false });
    const { GET } = await import("./route");

    const response = await GET(makeRequest(URL_OK));

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "provider_error" });
  });

  it("returns the extracted portions (and only those) for a real Foundation response, sending USDA only the id + key", async () => {
    fetchUsdaFoodDetails.mockResolvedValue({ ok: true, food: (detailsFixture as Record<string, unknown>)["747447"] });
    const { GET } = await import("./route");

    const response = await GET(makeRequest(URL_OK));
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ portions: [{ quantity: 1, unit: "cup, chopped", gramWeight: 76 }] });
    expect(text).not.toContain("test-key");
    expect(fetchUsdaFoodDetails).toHaveBeenCalledWith("747447", "test-key");
  });

  it("returns an empty list (not an error) for a food with no portions or an unknown id (404)", async () => {
    const { GET } = await import("./route");

    fetchUsdaFoodDetails.mockResolvedValue({ ok: true, food: (detailsFixture as Record<string, unknown>)["2549992"] });
    expect(await (await GET(makeRequest(URL_OK))).json()).toEqual({ portions: [] });

    fetchUsdaFoodDetails.mockResolvedValue({ ok: true, food: null });
    const notFound = await GET(makeRequest(URL_OK));
    expect(notFound.status).toBe(200);
    expect(await notFound.json()).toEqual({ portions: [] });
  });

  it("counts against the same per-user rate-limit bucket as /search", async () => {
    // Use up 29 of the 30 allowed requests "as /search", then one details call fits and the next is limited.
    for (let i = 0; i < 29; i++) expect(isWithinLookupRateLimit("user-1")).toBe(true);
    fetchUsdaFoodDetails.mockResolvedValue({ ok: true, food: null });
    const { GET } = await import("./route");

    expect((await GET(makeRequest(URL_OK))).status).toBe(200);
    fetchUsdaFoodDetails.mockClear();
    const limited = await GET(makeRequest(URL_OK));

    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(fetchUsdaFoodDetails).not.toHaveBeenCalled();
  });
});
