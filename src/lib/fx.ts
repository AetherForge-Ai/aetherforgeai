/**
 * Live FX rates — SERVER-ONLY.
 *
 * Fetches current exchange rates and normalises them to "1 unit → NZD" so the
 * Stox portfolio total (NZD) can convert AUD (.AX) and USD holdings correctly.
 * Uses the keyless open.er-api.com endpoint. On any failure it falls back to
 * the BASELINE_FX_TO_NZD table so the app never breaks — it just uses slightly
 * stale rates. Results are cached in-memory for the process lifetime (TTL).
 */

import { BASELINE_FX_TO_NZD, normalizeFxRates, type CurrencyCode, type FxRatesToNZD } from "./currency";

export interface FxSnapshot {
  ratesToNZD: FxRatesToNZD;
  /** Always false. A daily rate is not an intraday quote. */
  live: boolean;
  /** True when the rate was fetched, false when the baseline table is in use or the provider sent no rate time. */
  sourced: boolean;
  /** Provider rate time (open.er-api time_last_update_unix) as ISO. Null when that field is missing or the baseline table is in use. Never the fetch clock. */
  asOf: string | null;
  /** b90 M-2: when this server last fetched the provider successfully (ISO). This is the /status "Last OK" time; asOf stays the provider's own rate time. */
  fetchedAt?: string | null;
}

// One-hour in-memory cache. FX moves slowly enough that hourly is plenty and
// keeps us well within any free-tier limits.
const TTL_MS = 60 * 60 * 1000;
type FxMemory = { snapshot: FxSnapshot; fetchedAtMs: number; nextUpdateMs?: number | null };
let cache: FxMemory | null = null;
/** Last successful sourced snapshot. Never replaced by the baseline table or an older provider time. */
let lastOk: FxMemory | null = null;
/** FX P2 (b58): after the provider's announced next daily update, a cached rate is refetched straight away. */
export const FX_NEXT_UPDATE_GRACE_MS = 5 * 60 * 1000;
/** Cold SSR isolates share the last sourced snapshot through the colo Cache API. */
const FX_LAST_OK_URL = "https://af-internal.invalid/fx-last-ok";
const FX_COLO_READ_MS = 250;

/** Provider time of a sourced snapshot. Unsourced (baseline) and missing times are NaN. */
export function fxAsOfMs(snapshot: { sourced?: boolean; asOf?: string | null } | null | undefined): number {
  if (!snapshot?.sourced || !snapshot.asOf) return Number.NaN;
  const ms = Date.parse(snapshot.asOf);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/**
 * One FX snapshot for a render. A fetched body with an older provider time is
 * the stale platform cache and loses. The baseline table is unsourced and
 * never beats Last OK. No sourced snapshot is null.
 */
export function preferFxLastOk<T extends { sourced?: boolean; asOf?: string | null }>(
  fetched: T | null | undefined,
  previous: T | null | undefined,
): T | null {
  const fetchedMs = fxAsOfMs(fetched);
  const previousMs = fxAsOfMs(previous);
  const fetchedOk = Number.isFinite(fetchedMs);
  const previousOk = Number.isFinite(previousMs);
  if (fetchedOk && previousOk) return fetchedMs >= previousMs ? fetched! : previous!;
  if (fetchedOk) return fetched!;
  if (previousOk) return previous!;
  return null;
}

/** True when a cached FX snapshot should still be served. */
export function fxCacheFresh(
  entry: { fetchedAtMs: number; nextUpdateMs?: number | null } | null,
  nowMs: number
): boolean {
  if (!entry || nowMs - entry.fetchedAtMs >= TTL_MS) return false;
  if (entry.nextUpdateMs && nowMs >= entry.nextUpdateMs + FX_NEXT_UPDATE_GRACE_MS) return false;
  return true;
}

/**
 * open.er-api.com returns rates with USD (or any base) as the base:
 *   { result: "success", base_code: "NZD", rates: { AUD: 0.92, USD: 0.60, ... } }
 * i.e. 1 NZD = rates[X] units of X. We want the inverse: 1 X = (1/rates[X]) NZD.
 */
/** open.er-api time_last_update_unix → ISO. Missing or invalid is null, never the fetch clock. */
export function providerRateAsOf(unix: unknown): string | null {
  const n = typeof unix === "number" ? unix : typeof unix === "string" && unix.trim() ? Number(unix) : NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n > 1e12 ? n : n * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function fetchLiveRatesToNZD(fresh = false): Promise<{ rates: FxRatesToNZD; asOf: string | null; nextUpdateMs: number | null }> {
  const res = await fetch("https://open.er-api.com/v6/latest/NZD", {
    // Revalidate hourly at the platform layer too; once the provider's daily update is due, skip that layer
    // (FX P2: the platform copy could hold yesterday's rate for up to another hour).
    ...(fresh ? { cache: "no-store" } : { next: { revalidate: 3600 } }),
    // b31 REG-1: never hang a render on the FX provider; the caller falls back.
    signal: AbortSignal.timeout(1_500),
  } as RequestInit);

  if (!res.ok) throw new Error(`FX endpoint HTTP ${res.status}`);

  const json = (await res.json()) as {
    result?: string;
    rates?: Record<string, number>;
    time_last_update_unix?: number;
    time_next_update_unix?: number;
  };

  if (json.result !== "success" || !json.rates) {
    throw new Error("FX endpoint returned no rates");
  }

  const audPerNzd = json.rates.AUD;
  const usdPerNzd = json.rates.USD;

  if (!audPerNzd || !usdPerNzd) throw new Error("FX endpoint missing AUD/USD");

  // er-api base NZD: rates.USD is USD per 1 NZD (~0.57), NOT NZD per 1 USD.
  // Invert, then run the direction guard so a payload that is already NZD-per-USD
  // (or a missed invert) cannot be stored as a sub-1 multiplier.
  return {
    rates: normalizeFxRates({
      NZD: 1,
      AUD: 1 / audPerNzd,
      USD: 1 / usdPerNzd,
    }),
    asOf: providerRateAsOf(json.time_last_update_unix),
    nextUpdateMs: ((next) => (next ? Date.parse(next) : null))(providerRateAsOf(json.time_next_update_unix)),
  };
}

const HISTORICAL_TTL_MS = 6 * 60 * 60 * 1000;
const historicalCache = new Map<string, { rate: number; at: number }>();

/**
 * NZD per 1 unit of currency on a past trade date (Frankfurter).
 * Null when the day is missing or the feed has no print. Today's snapshot is separate.
 * A positive print is cached for six hours. A timeout is not cached and is not a booking rate.
 */
export async function historicalNzdPerUnit(
  currency: CurrencyCode,
  day: string | null | undefined
): Promise<number | null> {
  if (currency === "NZD") return 1;
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const key = `${currency}|${day}`;
  const hit = historicalCache.get(key);
  if (hit && Date.now() - hit.at < HISTORICAL_TTL_MS) return hit.rate;
  try {
    const res = await fetch(`https://api.frankfurter.dev/v1/${day}?from=${currency}&to=NZD`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { rates?: { NZD?: number } };
    const rate = Number(json?.rates?.NZD);
    if (!(rate > 0) || !Number.isFinite(rate)) return null;
    historicalCache.set(key, { rate, at: Date.now() });
    return rate;
  } catch (err) {
    console.error("[fx] Historical rate lookup failed:", err);
    return null;
  }
}

type FxEdgeCache = {
  match(key: string): Promise<Response | undefined>;
  put(key: string, res: Response): Promise<void>;
};

function fxEdgeCache(): FxEdgeCache | null {
  try {
    const caches = (globalThis as { caches?: { default?: FxEdgeCache } }).caches;
    return caches?.default ?? null;
  } catch {
    return null;
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

function asFxMemory(value: unknown): FxMemory | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as FxMemory;
  const usd = Number(entry.snapshot?.ratesToNZD?.USD);
  if (!entry.snapshot || !(usd > 0) || !(entry.fetchedAtMs > 0) || !Number.isFinite(fxAsOfMs(entry.snapshot))) return null;
  return { snapshot: entry.snapshot, fetchedAtMs: entry.fetchedAtMs, nextUpdateMs: entry.nextUpdateMs ?? null };
}

/** Last sourced snapshot written by any isolate in this colo. Null when the Cache API is absent. */
async function readColoLastOk(): Promise<FxMemory | null> {
  const edge = fxEdgeCache();
  if (!edge) return null;
  try {
    const hit = await withTimeout(edge.match(FX_LAST_OK_URL), FX_COLO_READ_MS);
    if (!hit) return null;
    return asFxMemory(await withTimeout(hit.json(), FX_COLO_READ_MS));
  } catch {
    return null;
  }
}

let coloWrite: Promise<void> = Promise.resolve();

function publishLastOk(entry: FxMemory) {
  const edge = fxEdgeCache();
  if (!edge) return;
  coloWrite = coloWrite
    .then(async () => {
      const current = await readColoLastOk();
      if (preferFxLastOk(entry.snapshot, current?.snapshot) !== entry.snapshot) return;
      await edge.put(
        FX_LAST_OK_URL,
        new Response(JSON.stringify(entry), { headers: { "Cache-Control": "max-age=86400" } }),
      );
    })
    .catch(() => undefined);
}

/** Keep Last OK only when this snapshot's provider time is current. */
async function rememberSourced(snapshot: FxSnapshot, fetchedAtMs: number, nextUpdateMs: number | null) {
  if (!Number.isFinite(fxAsOfMs(snapshot))) return;
  if (!lastOk) lastOk = await readColoLastOk();
  const entry: FxMemory = { snapshot, fetchedAtMs, nextUpdateMs };
  if (preferFxLastOk(snapshot, lastOk?.snapshot) !== snapshot) return;
  lastOk = entry;
  publishLastOk(entry);
}

/**
 * Resolve FX rates (live if possible, cached, baseline on failure).
 * Never throws — always returns a usable snapshot. A failed fetch still
 * returns the baseline table so a booking can refuse it. Display paths
 * use getFxLastOkSnapshot, which will not pair that table with a price.
 */
export async function getFxSnapshot(nowMs?: number): Promise<FxSnapshot> {
  const t = nowMs ?? Date.now();

  if (cache && fxCacheFresh(cache, t)) {
    return cache.snapshot;
  }

  // FX P2: the cache expired because the provider's daily update is due, so ask the provider directly.
  const updateDue = Boolean(cache?.nextUpdateMs && t >= cache.nextUpdateMs + FX_NEXT_UPDATE_GRACE_MS);
  try {
    const fetched = await fetchLiveRatesToNZD(updateDue);
    const snapshot: FxSnapshot = {
      ratesToNZD: fetched.rates,
      live: false,
      sourced: fetched.asOf != null,
      asOf: fetched.asOf,
      fetchedAt: new Date(t).toISOString(),
    };
    cache = { snapshot, fetchedAtMs: t, nextUpdateMs: fetched.nextUpdateMs };
    await rememberSourced(snapshot, t, fetched.nextUpdateMs);
    console.log("[fx] Live FX rates resolved:", fetched.rates);
    return snapshot;
  } catch (err) {
    console.error("[fx] Live FX fetch failed, using baseline rates:", err);
    const snapshot: FxSnapshot = {
      ratesToNZD: { ...BASELINE_FX_TO_NZD },
      live: false,
      sourced: false,
      asOf: null,
    };
    // Cache the baseline briefly too so we don't hammer a failing endpoint.
    cache = { snapshot, fetchedAtMs: t };
    return snapshot;
  }
}

/**
 * The rate the home FX line and /status show. A fresh Last OK is returned
 * before a platform-cached or failed fetch, so a cold SSR isolate does not
 * convert prices with a stale cache or the baseline table.
 */
export async function getFxLastOkSnapshot(nowMs?: number): Promise<FxSnapshot> {
  const t = nowMs ?? Date.now();
  if (!lastOk) lastOk = await readColoLastOk();
  if (lastOk && fxCacheFresh(lastOk, t)) return lastOk.snapshot;
  const fetched = await getFxSnapshot(t);
  return preferFxLastOk(fetched, lastOk?.snapshot) ?? fetched;
}

/** Drops this isolate's FX memory. The colo copy is left in place. */
export function resetFxForTests(opts?: { keepLastOk?: boolean }) {
  cache = null;
  if (!opts?.keepLastOk) lastOk = null;
}

/** Resolves after the colo Last OK write started by the last successful fetch. */
export function flushFxLastOkWritesForTests(): Promise<void> {
  return coloWrite;
}
