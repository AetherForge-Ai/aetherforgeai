import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertCurrency, formatMoney } from "@/lib/currency";
import { fxRateLine } from "@/lib/tape-display";
import type { FxSnapshot } from "@/lib/fx";

const GOLD_USD = 3795.15;
const SILVER_USD = 46.35;
const LAST_OK = 1.8587;
const STALE = 1.67;
const QUOTED_AT = "2026-12-06T18:15:20.000Z";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function fxPayload(nzdPerUsd: number, asOfUnix: number, nextUnix: number) {
  return {
    result: "success",
    rates: { AUD: 1 / 1.09, USD: 1 / nzdPerUsd },
    time_last_update_unix: asOfUnix,
    time_next_update_unix: nextUnix,
  };
}

function sourced(usd: number, asOf: string): FxSnapshot {
  return { ratesToNZD: { NZD: 1, USD: usd, AUD: 1.09 }, live: false, sourced: true, asOf, fetchedAt: asOf };
}

function baseline(): FxSnapshot {
  return { ratesToNZD: { NZD: 1, USD: STALE, AUD: 1.09 }, live: false, sourced: false, asOf: null };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("HOME-METALS-FX-1: one FX snapshot for Gold and Silver", () => {
  it("prints NZ$ from the current Last OK rate, not a stale or baseline cache", async () => {
    const { preferFxLastOk, sourcedNzdPerUsd } = await load();
    const last = sourced(LAST_OK, "2026-12-06T00:00:00.000Z");
    const stale = sourced(STALE, "2026-12-05T00:00:00.000Z");
    const chosen = preferFxLastOk(stale, last);
    expect(chosen?.ratesToNZD.USD).toBe(LAST_OK);
    expect(preferFxLastOk(baseline(), last)?.ratesToNZD.USD).toBe(LAST_OK);
    expect(preferFxLastOk(baseline(), null)).toBeNull();
    expect(sourcedNzdPerUsd(baseline())).toBeNull();
    expect(sourcedNzdPerUsd(last)).toBe(LAST_OK);

    const newer = sourced(1.86, "2026-12-07T00:00:00.000Z");
    expect(preferFxLastOk(newer, last)?.ratesToNZD.USD).toBe(1.86);

    const gold = convertCurrency(GOLD_USD, "USD", "NZD", chosen!.ratesToNZD);
    const silver = convertCurrency(SILVER_USD, "USD", "NZD", chosen!.ratesToNZD);
    expect(formatMoney(GOLD_USD, "USD")).toBe("US$3,795.15");
    expect(formatMoney(SILVER_USD, "USD")).toBe("US$46.35");
    // The FX line shows the rate to 4 decimals. Those USD prints times 1.8587
    // are NZ$7,054.05 / NZ$86.15. NZ$7,054.12 / NZ$86.16 is not one rate
    // applied to those already-rounded USD figures.
    expect(formatMoney(gold, "NZD")).toBe("NZ$7,054.05");
    expect(formatMoney(silver, "NZD")).toBe("NZ$86.15");
    expect(fxRateLine(chosen!.ratesToNZD)).toBe("1 USD = NZ$1.8587 · 1 AUD = NZ$1.0900");
    expect(gold / GOLD_USD).toBeCloseTo(silver / SILVER_USD, 8);
    expect(formatMoney(convertCurrency(GOLD_USD, "USD", "NZD", stale.ratesToNZD), "NZD")).toBe("NZ$6,337.90");
  });

  it("converts NZ$ with the same 4dp rate the FX line shows", async () => {
    const { nzdAtShownFx } = await load();
    const raw = 1.85874;
    const rates = { NZD: 1 as const, USD: raw, AUD: 1.09 };
    expect(fxRateLine(rates)).toBe("1 USD = NZ$1.8587 · 1 AUD = NZ$1.0900");
    expect(formatMoney(nzdAtShownFx(GOLD_USD, raw), "NZD")).toBe("NZ$7,054.05");
    expect(formatMoney(nzdAtShownFx(SILVER_USD, raw), "NZD")).toBe("NZ$86.15");
    expect(nzdAtShownFx(GOLD_USD, raw)).toBeCloseTo(GOLD_USD * 1.8587, 6);
    expect(nzdAtShownFx(SILVER_USD, raw)).toBeCloseTo(SILVER_USD * 1.8587, 6);
    expect(nzdAtShownFx(GOLD_USD, null)).toBe(0);
  });

  it("does not pair a stale cached FX fetch with fresh USD once Last OK is newer", async () => {
    const fx = wire();
    const { getFxSnapshot, getFxLastOkSnapshot, getMetalsSpot } = await load();
    const asOf = 1_765_000_000;
    const tSeed = asOf * 1000 + 5_000;
    fx.mode = "ok";
    fx.asOf = asOf;
    await getFxSnapshot(tSeed);

    const tLater = tSeed + 2 * 60 * 60 * 1000;
    fx.mode = "stale";
    fx.asOf = asOf - 86_400;
    const booking = await getFxSnapshot(tLater);
    const spotFx = await getFxLastOkSnapshot(tLater);
    const spot = await getMetalsSpot(tLater);

    expect(booking.sourced).toBe(true);
    expect(booking.ratesToNZD.USD).toBeCloseTo(STALE, 4);
    expect(spotFx.ratesToNZD.USD).toBeCloseTo(LAST_OK, 4);
    expect(spot.gold.usdPerOz).toBe(GOLD_USD);
    expect(spot.silver.usdPerOz).toBe(SILVER_USD);
    expect(spot.fxLive).toBe(true);
    expect(formatMoney(spot.gold.nzdPerOz, "NZD")).toBe("NZ$7,054.05");
    expect(formatMoney(spot.silver.nzdPerOz, "NZD")).toBe("NZ$86.15");
    expect(spot.gold.nzdPerOz / spot.gold.usdPerOz).toBeCloseTo(spot.silver.nzdPerOz / spot.silver.usdPerOz, 8);
    expect(formatMoney(spot.gold.nzdPerOz, "NZD")).not.toBe("NZ$6,337.90");
  });

  it("recomputes NZ$ from a new Last OK without refetching a fresh USD quote", async () => {
    const fx = wire();
    const { getMetalsSpot } = await load();
    const t0 = 1_700_000_000_000;
    fx.mode = "stale";
    fx.asOf = Math.floor((t0 - 86_400_000) / 1000);
    fx.next = Math.floor((t0 - 4 * 60_000) / 1000);
    const first = await getMetalsSpot(t0);
    const goldCalls = fx.calls.filter((href) => href.includes("gold-api.com")).length;

    fx.mode = "ok";
    fx.asOf = Math.floor(t0 / 1000);
    fx.next = Math.floor((t0 + 86_400_000) / 1000);
    const second = await getMetalsSpot(t0 + 90_000);

    expect(first.gold.usdPerOz).toBe(GOLD_USD);
    expect(second.gold.usdPerOz).toBe(first.gold.usdPerOz);
    expect(second.silver.usdPerOz).toBe(first.silver.usdPerOz);
    expect(first.gold.nzdPerOz / first.gold.usdPerOz).toBeCloseTo(STALE, 4);
    expect(formatMoney(second.gold.nzdPerOz, "NZD")).toBe("NZ$7,054.05");
    expect(formatMoney(second.silver.nzdPerOz, "NZD")).toBe("NZ$86.15");
    expect(fx.calls.filter((href) => href.includes("gold-api.com"))).toHaveLength(goldCalls);
  });

  it("leaves NZ$ blank when no Last OK rate exists", async () => {
    const fx = wire();
    fx.mode = "down";
    const { getMetalsSpot, getFxLastOkSnapshot } = await load();
    const t = 1_700_000_000_000;
    const fxSnap = await getFxLastOkSnapshot(t);
    const spot = await getMetalsSpot(t);
    expect(fxSnap.sourced).toBe(false);
    expect(fxSnap.ratesToNZD.USD).toBe(STALE);
    expect(spot.live).toBe(true);
    expect(spot.fxLive).toBe(false);
    expect(spot.gold.usdPerOz).toBe(GOLD_USD);
    expect(spot.silver.usdPerOz).toBe(SILVER_USD);
    expect(spot.gold.nzdPerOz).toBe(0);
    expect(spot.silver.nzdPerOz).toBe(0);
    expect(spot.gold.nzdPerOz).not.toBeCloseTo(GOLD_USD * STALE, 0);
  });

  it("a cold isolate uses the colo Last OK rate when its own fetch fails", async () => {
    const fx = wire();
    const colo = new Map<string, string>();
    vi.stubGlobal("caches", {
      default: {
        async match(key: string) {
          const body = colo.get(key);
          return body ? new Response(body) : undefined;
        },
        async put(key: string, res: Response) {
          colo.set(key, await res.text());
        },
      },
    });
    const first = await load();
    const t = 1_765_000_000_000;
    fx.mode = "ok";
    fx.asOf = 1_765_000_000;
    await first.getFxSnapshot(t);
    await first.flushFxLastOkWritesForTests();
    expect(colo.size).toBe(1);

    first.resetFxForTests();
    first.resetMetalsCacheForTests();
    fx.mode = "down";
    const spot = await first.getMetalsSpot(t + 30_000);
    const booking = await first.getFxSnapshot(t + 30_000);
    expect(formatMoney(spot.gold.nzdPerOz, "NZD")).toBe("NZ$7,054.05");
    expect(formatMoney(spot.silver.nzdPerOz, "NZD")).toBe("NZ$86.15");
    expect(spot.gold.usdPerOz).toBe(GOLD_USD);
    expect(booking.sourced).toBe(false);
    expect(booking.ratesToNZD.USD).toBe(STALE);
  });

  it("the home cards do not print a zero or baseline NZ$ figure", () => {
    const home = readFileSync("src/components/home/HomeMetalsPrices.tsx", "utf8");
    const tape = readFileSync("src/components/MarketTicker.tsx", "utf8");
    const desk = readFileSync("src/components/dashboard/PreciousMetals.tsx", "utf8");
    const quote = readFileSync("src/app/api/tickers/quote/route.ts", "utf8");
    expect(home).toContain("row.nzdPerOz > 0");
    expect(home).toContain("NZ$ —");
    expect(tape).toContain("it.s.nzdPerOz > 0");
    expect(tape).toContain("NZ$ —");
    expect(desk).toContain("deskTodayNzd");
    expect(desk).toContain("totals.value != null");
    expect(desk).not.toContain("h.ounces * spotFor");
    expect(quote).toContain("quotedMetalNzd");
  });
});

function wire() {
  const state = {
    mode: "ok" as "ok" | "stale" | "down",
    asOf: 1_765_000_000,
    next: 1_765_000_000 + 86_400,
    calls: [] as string[],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const href = String(url);
      state.calls.push(href);
      if (href.includes("gold-api.com/price/XAU")) return json({ price: GOLD_USD, updatedAt: QUOTED_AT });
      if (href.includes("gold-api.com/price/XAG")) return json({ price: SILVER_USD, updatedAt: QUOTED_AT });
      if (href.includes("open.er-api.com")) {
        if (state.mode === "down") throw new Error("fx down");
        const rate = state.mode === "stale" ? STALE : LAST_OK;
        return json(fxPayload(rate, state.asOf, state.next));
      }
      throw new Error(`unexpected ${href}`);
    }),
  );
  return state;
}

async function load() {
  const fx = await import("@/lib/fx");
  const metals = await import("@/lib/metals");
  return { ...fx, ...metals };
}
