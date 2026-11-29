/**
 * DEX-FALLBACK-1: upstream 429, 5xx and timeouts must not crash the DEX list.
 * The last good list is labelled stale, and a later success replaces it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { GET } from "@/app/api/crypto/dex/route";
import { LIVE_DEX_UNAVAILABLE } from "@/lib/crypto-api-body";
import { dexRefreshSettled, resetSnapshotUpgradeBackoff } from "@/lib/crypto-board-store";
import type { DexTokenRow } from "@/lib/crypto-dex";
import {
  installSeedFetch,
  loadKeylessDexMarkets,
  resetSeedFetch,
  setDexRetryDelaysForTests,
} from "@/lib/crypto-keyless-seed";
import {
  clearSnapshotMemory,
  installSnapshotDurable,
  persistDexSnapshot,
  resetCryptoSnapshotsForTests,
  type SnapshotDurable,
  type SnapshotId,
} from "@/lib/crypto-snapshot";
import {
  dexBackoffMs,
  dexBlockedCount,
  dexNegativeBlocked,
  dexNoteGiveUp,
  resetDexUpstreamForTests,
  setDexClockForTests,
} from "@/lib/dex-fallback";

function memoryDurable(): SnapshotDurable {
  const store = new Map<SnapshotId, string>();
  return {
    read: async (id) => store.get(id) ?? null,
    write: async (id, body) => {
      store.set(id, body);
      return true;
    },
  };
}

function row(symbol: string, price = 2): DexTokenRow {
  return {
    id: symbol.toLowerCase(),
    symbol,
    name: symbol,
    price,
    priceUnavailable: false,
    volume24h: 1_000,
    network: "Ethereum",
    dex: "Uniswap",
    detailId: symbol.toLowerCase(),
    address: `eth_${symbol.toLowerCase()}`,
    reserveUsd: 50_000,
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function poolPayload(symbol: string, price: string) {
  return {
    data: [
      {
        id: "eth_pool",
        attributes: {
          base_token_price_usd: price,
          volume_usd: { h24: "1000" },
          reserve_in_usd: "80000",
          name: `${symbol} / WETH`,
        },
        relationships: {
          base_token: { data: { id: "eth_0xabc" } },
          dex: { data: { id: "uniswap_v2" } },
          network: { data: { id: "eth" } },
        },
      },
    ],
    included: [
      { id: "eth_0xabc", type: "token", attributes: { symbol, name: symbol, coingecko_coin_id: symbol.toLowerCase() } },
      { id: "uniswap_v2", type: "dex", attributes: { name: "Uniswap" } },
    ],
  };
}

const paprikaPool = {
  results: [
    {
      chain: "ethereum",
      dex_name: "Uniswap",
      price_usd: 0.0000042,
      volume_usd_24h: 1_000_000,
      liquidity_usd: 80_000,
      tokens: [{ id: "0x6982508145454ce325ddbe47a25d4ec3d2311933", chain: "ethereum" }],
    },
  ],
};

beforeEach(() => {
  installSnapshotDurable(memoryDurable());
  resetSnapshotUpgradeBackoff();
  resetSeedFetch();
  resetDexUpstreamForTests();
  setDexRetryDelaysForTests([1, 1]);
});

afterEach(async () => {
  await dexRefreshSettled();
  resetSeedFetch();
  resetDexUpstreamForTests();
  setDexRetryDelaysForTests(null);
  resetSnapshotUpgradeBackoff();
  resetCryptoSnapshotsForTests();
});

describe("DEX upstream fallback", () => {
  it("on 429 with Retry-After serves the last good list labelled stale and does not storm", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    let gt = 0;
    installSeedFetch(async (url) => {
      const href = String(url);
      if (href.includes("geckoterminal.com")) {
        gt += 1;
        return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
      }
      return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
    });
    const first = GET();
    const second = GET();
    const res = await first;
    await second;
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=30, stale-while-revalidate=60");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.stale).toBe(true);
    expect(body.printedAt).toBe(savedAt);
    expect(body.notice).toMatch(/stale/i);
    expect(body.notice).toContain(savedAt);
    expect(body.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");
    expect(JSON.stringify(body)).not.toMatch(/rate limited|GeckoTerminal \d/);
    expect(gt).toBeGreaterThan(0);
    expect(gt).toBeLessThanOrEqual(2);
    const after = gt;
    await loadKeylessDexMarkets({ budgetMs: 1_000 });
    expect(gt).toBe(after);
  });

  it("on upstream 500 serves the last good list labelled stale", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    installSeedFetch(async () => new Response("upstream blew up", { status: 500 }));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=30, stale-while-revalidate=60");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.stale).toBe(true);
    expect(body.printedAt).toBe(savedAt);
    expect(body.notice).toMatch(/stale/i);
    expect(body.notice).toContain(savedAt);
    expect(body.data[0].symbol).toBe("PEPE");
    expect(JSON.stringify(body)).not.toContain("upstream blew up");
  });

  it("on timeout serves the last good list labelled stale", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    installSeedFetch(async () => {
      throw Object.assign(new Error("socket hang up"), { name: "TimeoutError" });
    });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=30, stale-while-revalidate=60");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.stale).toBe(true);
    expect(body.printedAt).toBe(savedAt);
    expect(body.notice).toContain(savedAt);
    expect(body.data[0].symbol).toBe("PEPE");
    expect(JSON.stringify(body)).not.toMatch(/socket hang up|TimeoutError/);
  });

  it("recovers to a fresh list once the upstream works again", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    let mode: "down" | "up" = "down";
    installSeedFetch(async (url) => {
      if (mode === "down") return new Response("down", { status: 500 });
      const href = String(url);
      if (href.includes("dexpaprika.com") && href.includes("ethereum")) return json(paprikaPool);
      if (href.includes("geckoterminal.com")) return json({ data: [], included: [] });
      return json({ results: [] });
    });
    const down = await GET();
    const downBody = await down.json();
    expect(downBody.stale).toBe(true);
    expect(downBody.data[0].price).toBe(2);
    await dexRefreshSettled();
    mode = "up";
    // The failure's short negative cache has elapsed. The 60s route backoff is reset below.
    setDexClockForTests(() => Date.now() + 5_000);
    resetSnapshotUpgradeBackoff();
    await GET();
    await dexRefreshSettled();
    const up = await GET();
    const upBody = await up.json();
    expect(up.status).toBe(200);
    expect(upBody.stale).not.toBe(true);
    expect(upBody.ok).toBe(true);
    const pepe = upBody.data.find((item: { symbol: string }) => item.symbol === "PEPE");
    expect(pepe.price).toBe(0.0000042);
  });

  it("with nothing cached, an upstream failure is a clear empty state", async () => {
    clearSnapshotMemory();
    installSeedFetch(async () => new Response("nope", { status: 503 }));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toEqual([]);
    expect(body.empty).toBe(true);
    expect(body.notice).toMatch(/not available/i);
    expect(body.notice).not.toBe(LIVE_DEX_UNAVAILABLE);
    expect(body.error).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("nope");
  });

  it("stays stale when a 429 is filled only from the GeckoTerminal page cache", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    let mode: "warm" | "limited" = "warm";
    installSeedFetch(async (url) => {
      if (mode === "limited") return new Response("rate limited", { status: 429, headers: { "retry-after": "30" } });
      const href = String(url);
      if (href.includes("geckoterminal.com")) return json(poolPayload("PEPE", "2"));
      return json({ results: [] });
    });
    await loadKeylessDexMarkets({ budgetMs: 2_000 });
    mode = "limited";
    const filled = await loadKeylessDexMarkets({ budgetMs: 2_000 });
    expect(filled.rows.length).toBeGreaterThan(0);
    resetSnapshotUpgradeBackoff();
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=30, stale-while-revalidate=60");
    const body = await res.json();
    expect(body.stale).toBe(true);
    expect(body.ok).toBe(true);
    expect(body.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");
    expect(JSON.stringify(body)).not.toMatch(/rate limited/);
  });

  it("a 400 on a list page does not retry, negative-caches the url, and stays stale", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    const hits = new Map<string, number>();
    installSeedFetch(async (url) => {
      const href = String(url);
      hits.set(href, (hits.get(href) ?? 0) + 1);
      return new Response("bad request raw", { status: 400 });
    });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.stale).toBe(true);
    expect(body.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");
    expect(JSON.stringify(body)).not.toContain("bad request raw");
    expect(hits.size).toBeGreaterThan(0);
    for (const [href, count] of hits) {
      expect(count).toBe(1);
      expect(dexNegativeBlocked(href)).toBe(true);
    }
    await loadKeylessDexMarkets({ budgetMs: 1_000 });
    for (const count of hits.values()) expect(count).toBe(1);
  });
});

describe("DEX upstream gate", () => {
  it("honours Retry-After inside a bound", () => {
    const now = 1_000_000;
    setDexClockForTests(() => now);
    expect(dexBackoffMs("30", now)).toBe(30_000);
    expect(dexBackoffMs("99999", now)).toBe(600_000);
    expect(dexBackoffMs("0", now)).toBe(1_000);
    const when = new Date(now + 45_000).toUTCString();
    expect(dexBackoffMs(when, now)).toBe(45_000);
  });

  it("caps the page-url negative cache at 64 and drops expired entries", () => {
    let now = 1_000_000;
    setDexClockForTests(() => now);
    for (let i = 0; i < 80; i++) dexNoteGiveUp(`https://api.geckoterminal.com/page/${i}`, "30");
    expect(dexBlockedCount()).toBe(64);
    expect(dexNegativeBlocked("https://api.geckoterminal.com/page/0")).toBe(false);
    expect(dexNegativeBlocked("https://api.geckoterminal.com/page/16")).toBe(true);
    expect(dexNegativeBlocked("https://api.geckoterminal.com/page/79")).toBe(true);
    now += 30_000;
    dexNoteGiveUp("https://api.geckoterminal.com/page/fresh", null);
    expect(dexBlockedCount()).toBe(1);
    expect(dexNegativeBlocked("https://api.geckoterminal.com/page/79")).toBe(false);
    expect(dexNegativeBlocked("https://api.geckoterminal.com/page/fresh")).toBe(true);
  });
});
