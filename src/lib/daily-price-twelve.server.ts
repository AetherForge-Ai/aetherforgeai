import "server-only";

import { isTwelveRateLimit, loadTwelveDailyBars, loadTwelveDailyBatch, TwelveCallError, TwelveRateLimit, type TwelveBatchFetchRequest, type TwelveFetchRequest } from "@/lib/daily-price-twelve";
import type { FeedBar } from "@/lib/daily-price-history";
import type { DirectoryName } from "@/lib/daily-price-directory";
import type { DailyMarket } from "@/lib/daily-price-sources";

/** One Twelve Data daily series. The request URL holds the key and is not logged. */
export async function fetchTwelveDailyBars(
  symbol: string,
  market: DailyMarket,
  dates: readonly string[]
): Promise<FeedBar[] | null> {
  return loadTwelveDailyBars({
    symbol,
    market,
    dates,
    fetchImpl: async (req: TwelveFetchRequest) => {
      const res = await fetch(req.url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 429 || isTwelveRateLimit(body, res.status)) throw new TwelveRateLimit();
      if (!res.ok) {
        console.error(`[daily-prices] Twelve Data HTTP ${res.status} for ${symbol}`);
        return null;
      }
      return body;
    },
  });
}

/** One time_series request for a batch that already shares a market and country. The URL is not logged. */
export async function fetchTwelveDailyBatch(
  names: readonly DirectoryName[],
  dates: readonly string[]
): Promise<Map<string, FeedBar[] | null>> {
  return loadTwelveDailyBatch({
    names,
    dates,
    fetchImpl: async (req: TwelveBatchFetchRequest) => {
      const res = await fetch(req.url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 429 || isTwelveRateLimit(body, res.status)) throw new TwelveRateLimit();
      if (!res.ok) {
        console.error(`[daily-prices] Twelve Data HTTP ${res.status} for ${req.symbols.length} symbols`);
        throw new TwelveCallError("http", res.status);
      }
      if (body == null) throw new TwelveCallError("null", null);
      return body;
    },
  });
}
