/**
 * CRYPTO-LIST-1: the kept official 400 stays on first paint, in market-cap
 * order, and a short or unverified CoinGecko write cannot replace it.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined, prefetch: () => undefined }),
  usePathname: () => "/markets",
  useSearchParams: () => new URLSearchParams("tab=crypto"),
}));

import { MarketsPageContent } from "@/components/dashboard/MarketsPageContent";
import type { CoinMarket } from "@/lib/crypto-market";
import {
  coingeckoOfficialWriteRefused,
  cryptoFirstPaintIndex,
  cryptoTabRowCount,
  isKeptOfficialCryptoList,
  sortCoinsByMarketCap,
} from "@/lib/crypto-official-list";
import type { PublicMarketIndex, PublicPriceRow } from "@/lib/public-market-types";
import {
  clearSnapshotMemory,
  installSnapshotDurable,
  persistCryptoSnapshot,
  readCryptoSnapshot,
  resetCryptoSnapshotsForTests,
  type SnapshotDurable,
  type SnapshotId,
} from "@/lib/crypto-snapshot";

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function coin(partial: Partial<CoinMarket> & Pick<CoinMarket, "symbol" | "price">): CoinMarket {
  return {
    id: partial.id || partial.symbol.toLowerCase(),
    name: partial.name || partial.symbol,
    image: "",
    rank: partial.rank ?? 1,
    marketCap: partial.marketCap ?? 1_000_000,
    fdv: null,
    volume24h: partial.volume24h ?? 100,
    change1h: partial.change1h ?? 0.1,
    change24h: 1,
    change7d: 2,
    high24h: null,
    low24h: null,
    circulatingSupply: partial.circulatingSupply ?? 1_000_000,
    totalSupply: null,
    maxSupply: null,
    ath: null,
    athDate: null,
    atl: null,
    atlDate: null,
    sparkline7d: [],
    source: partial.source || "coingecko",
    ...partial,
  };
}

const MAJORS: Array<[string, string, string, number]> = [
  ["BTC", "bitcoin", "Bitcoin", 1_900_000_000_000],
  ["ETH", "ethereum", "Ethereum", 400_000_000_000],
  ["USDT", "tether", "Tether", 140_000_000_000],
  ["BNB", "binancecoin", "BNB", 90_000_000_000],
  ["SOL", "solana", "Solana", 80_000_000_000],
];

/** 400 priced CoinGecko rows. Stored smallest-cap first so order is not the serve order. */
function officialList(): CoinMarket[] {
  const majors = MAJORS.map(([symbol, id, name, marketCap], index) =>
    coin({ symbol, id, name, marketCap, rank: index + 1, price: 100 - index })
  );
  const rest = Array.from({ length: 395 }, (_, index) =>
    coin({
      symbol: `C${index}`,
      id: `coin-${index}`,
      name: `Coin ${index}`,
      rank: index + 6,
      price: 1 + (index % 50),
      marketCap: 1_000_000_000 - index,
    })
  );
  return [...rest, ...majors];
}

function memoryDurable(): SnapshotDurable {
  const store = new Map<SnapshotId, string>();
  return {
    async read(id) {
      return store.get(id) ?? null;
    },
    async write(id, body) {
      store.set(id, body);
      return true;
    },
  };
}

function row(coin: CoinMarket): PublicPriceRow {
  return {
    symbol: coin.symbol,
    name: coin.name,
    price: `US$${coin.price}`,
    change: "+1.00%",
    href: `/markets/crypto/${coin.id}`,
    usd: coin.price,
    marketCap: coin.marketCap,
    changePct: 1,
    quoteId: coin.id,
    source: "CoinGecko",
    asOf: "as of 7 Dec 2026, 9:00 am",
  };
}

/** CoinGecko rows that still include BTC and ETH, so only the length decides the guard. */
function sizedOfficialIncoming(length: number): CoinMarket[] {
  return Array.from({ length }, (_, index) =>
    coin({
      symbol: index === 0 ? "BTC" : index === 1 ? "ETH" : `B${index}`,
      id: `bound-${index}`,
      marketCap: 2_000_000_000 - index,
      price: 2,
    })
  );
}

function firstPaintIndex(coins: CoinMarket[]): PublicMarketIndex {
  const ordered = sortCoinsByMarketCap(coins);
  const tab = {
    id: "CRYPTO",
    title: "Crypto",
    asOf: "Prices as at 7 Dec 2026, 9:00 am",
    rows: ordered.slice(0, 25).map(row),
    listCount: ordered.length,
  };
  return { tabs: [tab], priceRowCount: tab.rows.length };
}

afterEach(() => {
  resetCryptoSnapshotsForTests();
  vi.restoreAllMocks();
});

describe("CRYPTO-LIST-1 official list order and write refusal", () => {
  it("orders the kept list by market cap, BTC then ETH, with SOL among the majors", () => {
    const ordered = sortCoinsByMarketCap(officialList());
    expect(ordered).toHaveLength(400);
    expect(ordered.slice(0, 5).map((coin) => coin.symbol)).toEqual(["BTC", "ETH", "USDT", "BNB", "SOL"]);
    expect(isKeptOfficialCryptoList(ordered)).toBe(true);
    expect(isKeptOfficialCryptoList(ordered.slice(0, 266))).toBe(false);
  });

  it("refuses a 266/400 CoinGecko write and a 400-row write missing BTC/ETH", () => {
    const kept = officialList();
    const short = Array.from({ length: 266 }, (_, index) =>
      coin({ symbol: index === 0 ? "BTC" : index === 1 ? "ETH" : `S${index}`, id: `short-${index}`, marketCap: 10_000 - index, price: 3 })
    );
    expect(coingeckoOfficialWriteRefused(kept, short)).toBe(true);
    const missing = Array.from({ length: 400 }, (_, index) =>
      coin({ symbol: `N${index}`, id: `n-${index}`, marketCap: 2_000_000 - index, price: 4 })
    );
    expect(coingeckoOfficialWriteRefused(kept, missing)).toBe(true);
    // A list that is not the official 400 is not rewritten here.
    expect(coingeckoOfficialWriteRefused(missing, short)).toBe(false);
    expect(coingeckoOfficialWriteRefused(kept, kept)).toBe(false);
  });

  it("refuses 359 rows against a kept 400 and allows 360", async () => {
    const kept = officialList();
    const refused = sizedOfficialIncoming(359);
    const allowed = sizedOfficialIncoming(360);
    expect(coingeckoOfficialWriteRefused(kept, refused)).toBe(true);
    expect(coingeckoOfficialWriteRefused(kept, allowed)).toBe(false);

    installSnapshotDurable(memoryDurable());
    const at = "2026-12-07T00:00:00.000Z";
    await persistCryptoSnapshot(kept, at);
    clearSnapshotMemory();

    await persistCryptoSnapshot(refused, "2026-12-07T00:02:00.000Z");
    clearSnapshotMemory();
    const held = await readCryptoSnapshot(50);
    expect(held?.at).toBe(at);
    expect(held?.coins).toHaveLength(400);

    await persistCryptoSnapshot(allowed, "2026-12-07T00:04:00.000Z");
    clearSnapshotMemory();
    const written = await readCryptoSnapshot(50);
    expect(written?.at).toBe("2026-12-07T00:04:00.000Z");
    expect(written?.coins.some((coin) => coin.symbol === "BTC")).toBe(true);
    expect(written?.coins.some((coin) => coin.symbol === "ETH")).toBe(true);
  });

  it("keeps the last-good 400 when an amber CoinGecko refresh is short or missing majors", async () => {
    installSnapshotDurable(memoryDurable());
    const at = "2026-12-01T00:00:00.000Z";
    await persistCryptoSnapshot(officialList(), at);
    clearSnapshotMemory();

    const short = Array.from({ length: 266 }, (_, index) =>
      coin({
        symbol: index === 0 ? "BTC" : `S${index}`,
        id: `short-${index}`,
        marketCap: 8_000 - index,
        price: 5,
        source: "coingecko",
      })
    );
    await persistCryptoSnapshot(short, "2026-12-07T00:20:00.000Z");
    clearSnapshotMemory();
    const kept = await readCryptoSnapshot(50);
    expect(kept?.coins).toHaveLength(400);
    expect(kept?.at).toBe(at);
    const symbols = new Set((kept?.coins || []).map((coin) => coin.symbol));
    expect(symbols.has("BTC")).toBe(true);
    expect(symbols.has("ETH")).toBe(true);
    expect(symbols.has("SOL")).toBe(true);

    const missing = Array.from({ length: 400 }, (_, index) =>
      coin({ symbol: `N${index}`, id: `n-${index}`, marketCap: 2_000_000 - index, price: 4, source: "coingecko" })
    );
    await persistCryptoSnapshot(missing, "2026-12-07T00:40:00.000Z");
    clearSnapshotMemory();
    const still = await readCryptoSnapshot(50);
    expect(still?.at).toBe(at);
    expect(still?.coins).toHaveLength(400);
    expect(still?.coins.some((coin) => coin.symbol === "ETH")).toBe(true);

    const refresh = officialList().map((coin) => ({ ...coin, price: coin.price + 1 }));
    await persistCryptoSnapshot(refresh, "2026-12-07T01:00:00.000Z");
    clearSnapshotMemory();
    const next = await readCryptoSnapshot(50);
    expect(next?.at).toBe("2026-12-07T01:00:00.000Z");
    expect(next?.coins).toHaveLength(400);
    expect(sortCoinsByMarketCap(next?.coins || []).slice(0, 2).map((coin) => coin.symbol)).toEqual(["BTC", "ETH"]);
  });
});

describe("CRYPTO-LIST-1 first paint of /markets?tab=crypto", () => {
  it("uses the snapshot fill when the bounded build has no crypto rows", () => {
    const empty = { tabs: [{ id: "CRYPTO", title: "Crypto", rows: [] }], priceRowCount: 0 };
    const filled = firstPaintIndex(officialList());
    expect(cryptoTabRowCount(empty)).toBe(0);
    expect(cryptoFirstPaintIndex(empty, filled)?.tabs.find((tab) => tab.id === "CRYPTO")?.rows[0]?.symbol).toBe("BTC");
    expect(cryptoFirstPaintIndex(filled, empty)).toBe(filled);
    const page = read("src/app/markets/page.tsx");
    expect(page).toMatch(/withDeadline\(ensureCryptoTab\(built\), 400, built\)/);
    expect(page).toContain("const CRYPTO_SNAPSHOT_PAINT_MS = 1_500");
    expect(page).toMatch(/withDeadline<PublicMarketIndex \| null>\(\s*ensureCryptoTab\(built \?\? \{ tabs: \[\], priceRowCount: 0 \}\),\s*CRYPTO_SNAPSHOT_PAINT_MS,\s*bounded,/);
    expect(page).toContain('tab === "CRYPTO" && cryptoTabRowCount(bounded) === 0');
    expect(page).toContain("cryptoFirstPaintIndex");
    expect(page).toContain('if (!index) return <MarketsTimeout />');
    expect(page).toContain('if (tab === "CRYPTO" && !bounded && cryptoTabRowCount(index) === 0) return <MarketsTimeout />');
    expect(read("src/lib/public-market-index.ts")).toContain("sortCoinsByMarketCap");
    expect(read("src/lib/crypto-snapshot.ts")).toContain("coingeckoOfficialWriteRefused");
    const explorer = read("src/components/dashboard/MarketsExplorer.tsx");
    expect(explorer).toContain("sortCoinsByMarketCap(seedCryptoTab?.rows ?? [])");
    expect(explorer).toContain('market === "Crypto" ? sortCoinsByMarketCap(rows) : rows');
  });

  it("server HTML shows the official rows, not an empty Loading prices body", () => {
    const painted = firstPaintIndex(officialList());
    const tab = painted.tabs[0];
    const index = { ...painted, tabs: [{ ...tab, rows: [...tab.rows].reverse() }] };
    const html = renderToStaticMarkup(
      createElement(MarketsPageContent, {
        preview: true,
        initialTab: "CRYPTO",
        index,
      })
    );
    const board = html.slice(html.indexOf("data-markets-board"));
    const btc = board.indexOf(">BTC<");
    const eth = board.indexOf(">ETH<");
    const usdt = board.indexOf(">USDT<");
    const bnb = board.indexOf(">BNB<");
    const sol = board.indexOf(">SOL<");
    expect(btc).toBeGreaterThan(-1);
    expect(eth).toBeGreaterThan(btc);
    expect(usdt).toBeGreaterThan(eth);
    expect(bnb).toBeGreaterThan(usdt);
    expect(sol).toBeGreaterThan(bnb);
    expect(html).toContain("Showing 400 of up to 400");
    expect(html).toContain("400 coins");
    expect(html).not.toContain("Loading prices");
    expect(html).not.toContain("No earlier price is stored.");
  });
});
