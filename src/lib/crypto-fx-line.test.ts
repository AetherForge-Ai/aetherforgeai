/**
 * CRYPTO-FX-1: /markets?tab=crypto paints today's NZ$ rate from the Last OK
 * snapshot. No sourced rate is an explicit gap, never Loading and never 0.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fxRateLine } from "@/lib/tape-display";
import {
  CRYPTO_FX_TAIL_MS,
  CRYPTO_NZD_RATE_UNAVAILABLE,
  cryptoFxAfterIndex,
  cryptoFxSeed,
  cryptoFxSettled,
  cryptoNzdFxLine,
  cryptoNzdPerUsd,
  pickCryptoFxSeed,
  type CryptoFxSeed,
} from "@/lib/crypto-fx-line";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/markets",
  useSearchParams: () => new URLSearchParams("tab=crypto"),
}));

import { MarketsPageContent } from "@/components/dashboard/MarketsPageContent";

const AS_OF = "2026-12-07T00:00:00.000Z";
const LAST_OK = { NZD: 1, USD: 1.85874, AUD: 1.09 };

function paint(initialFx: CryptoFxSeed | undefined, tab: "CRYPTO" | "NZX" = "CRYPTO"): string {
  return renderToStaticMarkup(
    createElement(MarketsPageContent, {
      preview: true,
      initialTab: tab,
      index: null,
      initialFx,
    }),
  );
}

function fxClause(html: string): string {
  const marker = 'data-crypto-nzd-fx="';
  const at = html.indexOf(marker);
  expect(at).toBeGreaterThan(-1);
  return html.slice(at, html.indexOf("</p>", at));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("CRYPTO-FX-1 crypto tab NZ$ line", () => {
  it("prints the same 4dp USD rate as the home FX line when Last OK is present", () => {
    const seed = cryptoFxSeed({ sourced: true, asOf: AS_OF, ratesToNZD: LAST_OK });
    expect(seed?.rates.USD).toBe(1.85874);
    expect(cryptoNzdPerUsd(seed)).toBe(1.85874);
    expect(cryptoNzdFxLine(seed)).toBe("1 USD = NZ$1.8587");
    expect(fxRateLine(LAST_OK)).toContain("1 USD = NZ$1.8587");

    const html = paint(seed);
    const clause = fxClause(html);
    expect(clause).toContain('data-crypto-nzd-fx="rate"');
    expect(clause).toContain("1 USD = NZ$1.8587");
    expect(clause).not.toContain("Loading today's NZ$ exchange rate");
    expect(html).not.toMatch(/NZ\$0|0\.0000|1\.6700/);
  });

  it("shows an explicit no-rate gap, not Loading and not zero, when nothing is sourced", () => {
    expect(cryptoFxSeed({ sourced: false, asOf: null, ratesToNZD: { NZD: 1, USD: 1.67, AUD: 1.09 } })).toBeNull();
    expect(cryptoFxSeed({ sourced: true, asOf: AS_OF, ratesToNZD: { NZD: 1, USD: 0, AUD: 1.09 } })).toBeNull();
    expect(cryptoFxSeed({ sourced: true, asOf: null, ratesToNZD: LAST_OK })).toBeNull();
    expect(cryptoNzdFxLine(null)).toBe(CRYPTO_NZD_RATE_UNAVAILABLE);
    expect(cryptoNzdFxLine({ rates: { NZD: 1, USD: 0, AUD: 1.09 }, asOf: AS_OF })).toBe(CRYPTO_NZD_RATE_UNAVAILABLE);
    expect(cryptoNzdFxLine({ rates: { NZD: 1, USD: 0.00001, AUD: 1.09 }, asOf: AS_OF })).toBe(CRYPTO_NZD_RATE_UNAVAILABLE);
    expect(CRYPTO_NZD_RATE_UNAVAILABLE).toContain("—");
    expect(CRYPTO_NZD_RATE_UNAVAILABLE).not.toMatch(/NZ\$0|0\.0000/);

    const html = paint(null);
    const clause = fxClause(html);
    expect(clause).toContain('data-crypto-nzd-fx="unavailable"');
    expect(clause).toContain("NZ$ rate unavailable");
    expect(clause).toContain("—");
    expect(clause).not.toContain("Loading today's NZ$ exchange rate");
    expect(html).not.toMatch(/1 USD = NZ\$0|0\.0000|1\.6700/);
  });

  it("the markets page seeds that line from getFxLastOkSnapshot", () => {
    const page = readFileSync("src/app/markets/page.tsx", "utf8");
    expect(page).toContain("getFxLastOkSnapshot()");
    expect(page).toContain("cryptoFxSeed");
    expect(page).toContain('cryptoFxAfterIndex(fxPromise, tab === "CRYPTO")');
    expect(page.indexOf("const fxPromise")).toBeLessThan(page.indexOf("await Promise.all"));
    expect(page.indexOf("await cryptoFxAfterIndex")).toBeGreaterThan(page.indexOf("cryptoTabRowCount(index) === 0"));
    expect(page).toContain("initialFx={initialFx}");
    expect(page).not.toContain("open.er-api.com");
    expect(page).not.toContain("getFxSnapshot");
    expect(page).not.toMatch(/withDeadline\(\s*getFxLastOkSnapshot/);
    const explorer = readFileSync("src/components/dashboard/MarketsExplorer.tsx", "utf8");
    expect(explorer).toContain("cryptoNzdFxLine(activeSeed)");
    expect(explorer).toContain("pickCryptoFxSeed(initialFx");
    expect(explorer).toContain("useFxRates(initialFx ?? undefined)");
    expect(explorer.match(/activeSeed\.rates\.USD/g)?.length).toBe(2);
    expect(explorer).not.toContain("fx.rates.USD");
    expect(readFileSync("src/lib/crypto-fx-line.ts", "utf8")).not.toContain("AUD: 0");
  });

  it("a slow SSR seed times out as undefined and the line waits for the hook", async () => {
    vi.useFakeTimers();
    try {
      const pending = new Promise<CryptoFxSeed | undefined>(() => undefined);
      const waited = cryptoFxAfterIndex(pending, true);
      let settled = false;
      void waited.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(CRYPTO_FX_TAIL_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(waited).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const html = paint(undefined);
    const clause = fxClause(html);
    expect(clause).toContain('data-crypto-nzd-fx="loading"');
    expect(clause).toContain("Loading today");
    expect(clause).toContain("NZ$ exchange rate");
    expect(clause).not.toContain("NZ$ rate unavailable");
    expect(cryptoFxSettled(undefined, false)).toBe(false);
  });

  it("a seed that lands inside the tail is kept, including an explicit empty rate", async () => {
    const seed = cryptoFxSeed({ sourced: true, asOf: AS_OF, ratesToNZD: LAST_OK });
    await expect(cryptoFxAfterIndex(Promise.resolve(seed), true)).resolves.toEqual(seed);
    await expect(cryptoFxAfterIndex(Promise.resolve(null), true)).resolves.toBeNull();
    expect(seed?.rates.AUD).toBe(1.09);
    expect(cryptoFxSeed({ sourced: true, asOf: AS_OF, ratesToNZD: { NZD: 1, USD: 1.85874 } })?.rates.AUD).toBeNaN();
  });

  it("a non-crypto tab passes no seed", async () => {
    const seed = cryptoFxSeed({ sourced: true, asOf: AS_OF, ratesToNZD: LAST_OK });
    await expect(cryptoFxAfterIndex(Promise.resolve(seed), false)).resolves.toBeUndefined();
    const html = paint(undefined, "NZX");
    expect(html).not.toContain("data-crypto-nzd-fx");
    expect(html).not.toContain("Loading today's NZ$ exchange rate");
    expect(html).not.toContain("NZ$ rate unavailable");
  });

  it("the hook's sourced rate replaces a null seed", () => {
    const picked = pickCryptoFxSeed(null, { rates: LAST_OK, asOf: AS_OF });
    expect(cryptoNzdFxLine(picked)).toBe("1 USD = NZ$1.8587");
    expect(cryptoFxSettled(null, true)).toBe(true);
    expect(pickCryptoFxSeed(null, { rates: LAST_OK, asOf: null })).toBeNull();
    expect(cryptoNzdFxLine(pickCryptoFxSeed(null, null))).toBe(CRYPTO_NZD_RATE_UNAVAILABLE);
    expect(pickCryptoFxSeed(undefined, { rates: LAST_OK, asOf: AS_OF })?.rates.USD).toBe(1.85874);
  });

  it("a live Last OK snapshot paints the rate, and a failed fetch does not paint the baseline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!String(url).includes("open.er-api.com")) throw new Error(String(url));
        return new Response(
          JSON.stringify({
            result: "success",
            rates: { AUD: 1 / 1.09, USD: 1 / 1.8587 },
            time_last_update_unix: 1_765_000_000,
            time_next_update_unix: 1_765_086_400,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );
    const fx = await import("@/lib/fx");
    fx.resetFxForTests();
    const snap = await fx.getFxLastOkSnapshot(1_765_000_000_000 + 5_000);
    const seed = cryptoFxSeed(snap);
    expect(snap.sourced).toBe(true);
    expect(cryptoNzdFxLine(seed)).toBe("1 USD = NZ$1.8587");
    expect(fxRateLine(snap.ratesToNZD)).toContain(cryptoNzdFxLine(seed));

    vi.resetModules();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fx down");
      }),
    );
    const fresh = await import("@/lib/fx");
    fresh.resetFxForTests();
    const missed = await fresh.getFxLastOkSnapshot(1_765_000_000_000);
    expect(missed.sourced).toBe(false);
    expect(missed.ratesToNZD.USD).toBe(1.67);
    expect(cryptoFxSeed(missed)).toBeNull();
    expect(cryptoNzdFxLine(cryptoFxSeed(missed))).toBe(CRYPTO_NZD_RATE_UNAVAILABLE);
    expect(cryptoNzdFxLine(cryptoFxSeed(missed))).not.toContain("1.6700");
  });
});
