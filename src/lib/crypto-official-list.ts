/**
 * The kept official crypto list is the stored 400 that already leads with the
 * majors. A short or unverified CoinGecko write must not replace it, and the
 * page serves that list in market-cap order. This does not invent BTC or ETH
 * on a list that does not already have them.
 */

/** Same bar as CRYPTO_REPLACE_MIN_SHARE. Below this, a CoinGecko write is short. */
export const OFFICIAL_WRITE_MIN_SHARE = 0.9;

type Listed = {
  symbol?: string | null;
  source?: string | null;
  marketCap?: number | null;
  rank?: number | null;
};

export function sortCoinsByMarketCap<T extends Listed>(coins: T[]): T[] {
  return [...coins].sort((a, b) => {
    const cap = (b.marketCap ?? 0) - (a.marketCap ?? 0);
    if (cap !== 0) return cap;
    const rank = (a.rank ?? 999999) - (b.rank ?? 999999);
    if (rank !== 0) return rank;
    return String(a.symbol || "").localeCompare(String(b.symbol || ""));
  });
}

function symbolsOf(coins: Listed[]): Set<string> {
  return new Set(coins.map((coin) => String(coin.symbol || "").trim().toUpperCase()).filter(Boolean));
}

/** The list production already serves: 400 rows that include BTC and ETH. */
export function isKeptOfficialCryptoList(coins: Listed[]): boolean {
  if (coins.length < 400) return false;
  const symbols = symbolsOf(coins);
  return symbols.has("BTC") && symbols.has("ETH");
}

function primarySource(coins: Listed[]): string {
  const counts = new Map<string, number>();
  for (const coin of coins) {
    const key = String(coin.source || "coingecko").trim().toLowerCase() || "coingecko";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let best = "coingecko";
  let n = 0;
  for (const [key, count] of counts) {
    if (count > n) {
      best = key;
      n = count;
    }
  }
  return best;
}

/**
 * True when this CoinGecko write must be dropped and the last-good official
 * list kept. A non-official stored list is left to the existing replace rules.
 * Short means under 90% of the saved rows (266/400). Unverified means BTC or ETH is missing.
 */
export function coingeckoOfficialWriteRefused(existing: Listed[], incoming: Listed[]): boolean {
  if (!isKeptOfficialCryptoList(existing)) return false;
  if (primarySource(incoming) !== "coingecko") return false;
  const symbols = symbolsOf(incoming);
  const short = incoming.length < Math.floor(existing.length * OFFICIAL_WRITE_MIN_SHARE);
  const missingMajors = !symbols.has("BTC") || !symbols.has("ETH");
  return short || missingMajors;
}

type PaintIndex = { tabs?: Array<{ id?: string; rows?: unknown[] }> };

export function cryptoTabRowCount(index: PaintIndex | null | undefined): number {
  return index?.tabs?.find((tab) => tab.id === "CRYPTO")?.rows?.length ?? 0;
}

/**
 * /markets?tab=crypto first paint. A bounded build with no crypto rows must not
 * become the document; the snapshot fill is the list. A build that already has
 * rows is left as it is.
 */
export function cryptoFirstPaintIndex<T extends PaintIndex>(bounded: T | null, filled: T | null): T | null {
  if (cryptoTabRowCount(bounded) > 0) return bounded;
  if (cryptoTabRowCount(filled) > 0) return filled;
  return bounded ?? filled;
}
