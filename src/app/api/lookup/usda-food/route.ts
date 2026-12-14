import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { fetchUsdaFoodDetails } from "@/lib/lookup/usda";
import { usdaPortionsFromFood } from "@/lib/domain/lookup";
import { isWithinLookupRateLimit } from "@/lib/lookup/rate-limit";

/**
 * Auth-gated, read-only proxy to USDA FoodData Central's per-food details endpoint -- Phase 6b Part 2.
 * Search results for generic foods (Foundation / SR Legacy / Survey) carry no serving info, so when the
 * user picks one, the panel asks this route for that single food's household portions (e.g. "1 cup,
 * chopped = 76 g"). Same conventions as `/api/lookup/search`: `USDA_FDC_API_KEY` is read server-side
 * only and never echoed; the only thing sent to USDA is the food id.
 *
 * `GET /api/lookup/usda-food?fdcId=<digits>`
 * - 401 `{ error: "unauthenticated" }` -- checked BEFORE anything else.
 * - 429 `{ error: "rate_limited" }` -- counted against the SAME per-user bucket as `/search`, so the
 *   two routes together can't exceed the limit that protects the shared USDA quota.
 * - 400 `{ error: "invalid_fdc_id" }` -- `fdcId` must be digits only (it goes into a URL path).
 * - 502 `{ error: "provider_error" }` -- key not configured, or USDA unreachable / erroring.
 * - 200 `{ portions: { quantity, unit, gramWeight }[] }` -- possibly empty (Branded foods, an unknown id).
 */
export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }

  if (!isWithinLookupRateLimit(user.id)) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  const { searchParams } = new URL(request.url);
  const fdcId = (searchParams.get("fdcId") ?? "").trim();
  if (!/^\d{1,12}$/.test(fdcId)) {
    return NextResponse.json({ error: "invalid_fdc_id" }, { status: 400 });
  }

  const apiKey = process.env.USDA_FDC_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ error: "provider_error" }, { status: 502 });
  }

  const result = await fetchUsdaFoodDetails(fdcId, apiKey);
  if (!result.ok) {
    return NextResponse.json({ error: "provider_error" }, { status: 502 });
  }

  return NextResponse.json({ portions: usdaPortionsFromFood(result.food) });
}
