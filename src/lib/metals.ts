/**
 * Live precious-metal spot prices — SERVER-ONLY.
 *
 * Gold (XAU) and silver (XAG) spot prices are quoted globally in USD per troy
 * ounce — the same figure Google surfaces for "gold price" / "silver price".
 * We pull the current-day spot from the keyless api.gold-api.com endpoint and
 * ALSO convert it into NZD (via the FX snapshot), because AetherForge presents
 * the precious-metals portfolio in NZD alongside the Stox NZD total worth.
 *
 * NEVER import this on the client. On any failure it falls back to a sensible
 * baseline so the feature never breaks — it just uses slightly stale prices.
 */

import { getFxLastOkSnapshot, type FxSnapshot } from "./fx";
import { roundFxRate } from "./currency";

export type MetalKey = "gold" | "silver";

export interface MetalSpot {
  /** Current spot price, USD per troy ounce (global benchmark). */
  usdPerOz: number;
  /** Same spot converted to NZD per troy ounce for the NZD portfolio. */
  nzdPerOz: number;
}

export interface MetalsSpot {
  gold: MetalSpot;
  silver: MetalSpot;
  /** true when the live endpoint answered, false when using the baseline. */
  live: boolean;
  /** true when the USD→NZD conversion used live FX (vs the baseline table). */
  fxLive: boolean;
  asOf: string; // ISO timestamp
  /** gold-api updatedAt. Absent on the hard-coded fallback. */
  quotedAt: string | null;
}

/**
 * Baseline USD/oz spot, used only when the live endpoint is unreachable.
 * Roughly mid-2026 levels; the live feed overrides these on every fetch.
 */
const BASELINE_USD_PER_OZ: Record<MetalKey, number> = {
  gold: 4160,
  silver: 62,
};

const SYMBOL: Record<MetalKey, string> = { gold: "XAU", silver: "XAG" };

// Short in-memory cache — spot moves intraday but a couple of minutes of
// freshness is plenty and keeps us well within the free endpoint's limits.
const TTL_MS = 2 * 60 * 1000;
type MetalsMemory = {
  goldUsd: number;
  silverUsd: number;
  live: boolean;
  quotedAt: string | null;
  fetchedAtMs: number;
  /** NZD per 1 USD baked into `snapshot`. Null when that snapshot has no sourced rate. */
  fxUsd: number | null;
  snapshot: MetalsSpot;
};
let cache: MetalsMemory | null = null;

/** NZD per 1 USD from a sourced snapshot. The baseline table is not a rate. */
export function sourcedNzdPerUsd(fx: FxSnapshot | null | undefined): number | null {
  if (!fx?.sourced || !fx.asOf) return null;
  const rate = Number(fx.ratesToNZD?.USD);
  return rate > 0 && Number.isFinite(rate) ? rate : null;
}

/**
 * USD/oz → NZ$/oz at the rate the FX line prints (4 decimal places).
 * A missing rate returns 0, which callers treat as unknown, not as a price.
 */
export function nzdAtShownFx(usdPerOz: number, nzdPerUsd: number | null): number {
  if (nzdPerUsd == null || !(usdPerOz > 0) || !Number.isFinite(usdPerOz)) return 0;
  const shown = roundFxRate(nzdPerUsd);
  if (!(shown > 0) || !Number.isFinite(shown)) return 0;
  return usdPerOz * shown;
}

/** Fetch one metal's USD/oz spot from the keyless gold-api.com endpoint. */
async function fetchMetalUsd(metal: MetalKey): Promise<{ price: number; updatedAt: string | null }> {
  const res = await fetch(`https://api.gold-api.com/price/${SYMBOL[metal]}`, {
    headers: { Accept: "application/json" },
    next: { revalidate: 120 },
  } as RequestInit);
  if (!res.ok) throw new Error(`gold-api HTTP ${res.status} for ${metal}`);
  const json = (await res.json()) as { price?: number; updatedAt?: string };
  const price = Number(json?.price);
  if (!isFinite(price) || price <= 0) throw new Error(`gold-api bad price for ${metal}`);
  const updatedAt = typeof json?.updatedAt === "string" && json.updatedAt.trim() ? json.updatedAt : null;
  return { price, updatedAt };
}

/**
 * Resolve current gold + silver spot (live if possible, cached, baseline USD
 * on feed failure). Never throws. NZ$ always uses the current Last OK FX
 * snapshot — the same one the home FX line and /status show. A cached USD
 * quote is reused, but its NZ$ is recomputed when that rate changes. The
 * multiplier is the same 4-decimal rate the FX line shows. With no sourced
 * rate the NZ$ figure is 0 so the card does not print the baseline table.
 */
export async function getMetalsSpot(nowMs?: number): Promise<MetalsSpot> {
  const t = nowMs ?? Date.now();
  const fx = await getFxLastOkSnapshot(t);
  const fxUsd = sourcedNzdPerUsd(fx);
  if (cache && t - cache.fetchedAtMs < TTL_MS && cache.fxUsd === fxUsd) return cache.snapshot;

  let goldUsd = BASELINE_USD_PER_OZ.gold;
  let silverUsd = BASELINE_USD_PER_OZ.silver;
  let live = false;
  let quotedAt: string | null = null;
  const reuseUsd = !!(cache && t - cache.fetchedAtMs < TTL_MS);
  if (reuseUsd && cache) {
    goldUsd = cache.goldUsd;
    silverUsd = cache.silverUsd;
    live = cache.live;
    quotedAt = cache.quotedAt;
  } else {
    try {
      const [g, s] = await Promise.all([fetchMetalUsd("gold"), fetchMetalUsd("silver")]);
      goldUsd = g.price;
      silverUsd = s.price;
      live = true;
      quotedAt = g.updatedAt ?? s.updatedAt;
      console.log(`[metals] Spot resolved — gold $${g.price.toFixed(2)}/oz, silver $${s.price.toFixed(2)}/oz`);
    } catch (err) {
      console.error("[metals] Spot fetch failed, using baseline prices:", err);
    }
  }

  const toNzd = (usd: number) => nzdAtShownFx(usd, fxUsd);
  const snapshot: MetalsSpot = {
    gold: { usdPerOz: goldUsd, nzdPerOz: toNzd(goldUsd) },
    silver: { usdPerOz: silverUsd, nzdPerOz: toNzd(silverUsd) },
    live,
    fxLive: fxUsd != null,
    asOf: new Date(t).toISOString(),
    quotedAt,
  };

  cache = {
    goldUsd,
    silverUsd,
    live,
    quotedAt,
    fetchedAtMs: reuseUsd && cache ? cache.fetchedAtMs : t,
    fxUsd,
    snapshot,
  };
  return snapshot;
}

/** Drops this isolate's metal USD cache. */
export function resetMetalsCacheForTests() {
  cache = null;
}
