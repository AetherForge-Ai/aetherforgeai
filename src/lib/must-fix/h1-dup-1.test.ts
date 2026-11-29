/**
 * H1-DUP-1: crypto and DEX market documents have one h1.
 * The /markets suspense fallback stays in the streamed HTML beside the resolved board.
 */
import { readFileSync } from "node:fs";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/markets",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

import { CryptoAssetPage } from "@/components/dashboard/CryptoAssetPage";
import { CoinDetailView } from "@/components/dashboard/crypto/CoinDetailView";
import { MarketsPageContent } from "@/components/dashboard/MarketsPageContent";
import { MarketsIndexPending } from "@/components/dashboard/MarketsIndexPending";

function h1s(html: string): string[] {
  return html.match(/<h1[\s>]/g) ?? [];
}

describe("H1-DUP-1 crypto and DEX pages", () => {
  it("the streamed crypto and DEX boards have exactly one h1", () => {
    for (const tab of ["CRYPTO", "DEX"] as const) {
      const html = renderToStaticMarkup(
        createElement(
          Fragment,
          null,
          createElement(MarketsIndexPending),
          createElement(MarketsPageContent, { preview: true, initialTab: tab, index: null }),
        ),
      );
      expect(h1s(html), tab).toHaveLength(1);
      expect(html).toContain(tab === "CRYPTO" ? ">Crypto markets</h1>" : ">DEX markets</h1>");
      expect(html).toContain('<h2 class="text-xl font-semibold">Markets</h2>');
    }
  });

  it("a DEX token with no coin page has exactly one h1", () => {
    const named = renderToStaticMarkup(
      createElement(CryptoAssetPage, { coinId: null, unavailable: true, symbol: "BULL", name: "BULL", market: "DEX", pageHeading: true }),
    );
    expect(h1s(named)).toHaveLength(1);
    expect(named).toContain(">BULL</h1>");
    expect(named).toContain('<p class="text-sm font-semibold text-muted-foreground">Crypto markets</p>');

    const bare = renderToStaticMarkup(
      createElement(CryptoAssetPage, { coinId: null, unavailable: true, market: "DEX", pageHeading: true }),
    );
    expect(h1s(bare)).toHaveLength(1);
    expect(bare).toContain('<h1 class="text-sm font-semibold text-muted-foreground">Crypto markets</h1>');
  });

  it("the coin page server h1 is not repeated by the client card", () => {
    const page = readFileSync("src/app/markets/crypto/[id]/page.tsx", "utf8");
    const success = page.slice(page.indexOf("the page h1 is always printed here"));
    const junk = page.slice(0, page.indexOf("the page h1 is always printed here"));
    expect(h1s(success)).toHaveLength(1);
    expect(h1s(junk)).toHaveLength(1);

    const card = renderToStaticMarkup(
      createElement(CoinDetailView, { coinId: "bitcoin", variant: "page", serverHeading: true, quotedLine: "US$1.00" }),
    );
    expect(h1s(card)).toHaveLength(0);
    expect(card).toContain("<h2");

    const shell = renderToStaticMarkup(createElement(CryptoAssetPage, { coinId: "bitcoin", quotedLine: "US$1.00" }));
    expect(h1s(shell)).toHaveLength(0);
  });
});
