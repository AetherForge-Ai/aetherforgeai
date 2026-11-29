/**
 * DEX-FALLBACK-1: upstream 429, 400, 5xx and timeouts must not crash the DEX route.
 * The last good list is labelled stale, a bad pair id stays a 4xx, and a later
 * success replaces the stale list.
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
  loadDexKey,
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

function poolPayload(symbol: string, price: string) {
  return {
    data: [
      {
        id: "eth_pool",
        attributes: { base_token_price_usd: price, volume_usd: { h24: "1000" }, reserve_in_usd: "80000", name: `${symbol} / WETH` },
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
    const first = GET(new Request("http://localhost/api/crypto/dex"));
    const second = GET(new Request("http://localhost/api/crypto/dex"));
    const res = await first;
    await second;
    expect(res.status).toBe(200);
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

  it("on upstream 400 serves the last good list, and an unknown id is a clean 404 that does not poison it", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    installSeedFetch(async (url) => {
      const href = String(url);
      if (href.includes("not-a-real")) return new Response("unknown pool raw", { status: 400 });
      if (href.includes("pepe-pool")) return json(poolPayload("PEPE", "2"));
      return new Response("bad request raw", { status: 400 });
    });
    const list = await GET(new Request("http://localhost/api/crypto/dex"));
    const listed = await list.json();
    expect(list.status).toBe(200);
    expect(listed.stale).toBe(true);
    expect(listed.printedAt).toBe(savedAt);
    expect(listed.notice).toMatch(/stale/i);
    expect(listed.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");
    expect(JSON.stringify(listed)).not.toContain("bad request raw");

    resetSnapshotUpgradeBackoff();
    const good = await GET(new Request("http://localhost/api/crypto/dex?id=pepe-pool"));
    const goodBody = await good.json();
    expect(good.status).toBe(200);
    expect(goodBody.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");

    const missing = await GET(new Request("http://localhost/api/crypto/dex?id=not-a-real"));
    const missingBody = await missing.json();
    expect(missing.status).toBe(404);
    expect(missingBody.ok).toBe(false);
    expect(missingBody.error).toMatch(/not found/i);
    expect(JSON.stringify(missingBody)).not.toContain("unknown pool raw");

    const again = await GET(new Request("http://localhost/api/crypto/dex?id=pepe-pool"));
    const againBody = await again.json();
    expect(again.status).toBe(200);
    expect(againBody.data.map((item: { symbol: string }) => item.symbol)).toContain("PEPE");
    expect(JSON.stringify(againBody)).not.toContain("unknown pool raw");

    const blank = await GET(new Request("http://localhost/api/crypto/dex?pair="));
    expect(blank.status).toBe(400);
  });

  it("on upstream 500 serves the last good list labelled stale", async () => {
    const savedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await persistDexSnapshot([row("PEPE", 2)], savedAt, ["geckoterminal"]);
    clearSnapshotMemory();
    installSeedFetch(async () => new Response("upstream blew up", { status: 500 }));
    const res = await GET(new Request("http://localhost/api/crypto/dex"));
    expect(res.status).toBe(200);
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
    const res = await GET(new Request("http://localhost/api/crypto/dex"));
    expect(res.status).toBe(200);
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
    const down = await GET(new Request("http://localhost/api/crypto/dex"));
    const downBody = await down.json();
    expect(downBody.stale).toBe(true);
    expect(downBody.data[0].price).toBe(2);
    await dexRefreshSettled();
    mode = "up";
    // The failure's short negative cache has elapsed. The 60s route backoff is reset below.
    setDexClockForTests(() => Date.now() + 5_000);
    resetSnapshotUpgradeBackoff();
    await GET(new Request("http://localhost/api/crypto/dex"));
    await dexRefreshSettled();
    const up = await GET(new Request("http://localhost/api/crypto/dex"));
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
    const res = await GET(new Request("http://localhost/api/crypto/dex"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data).toEqual([]);
    expect(body.empty).toBe(true);
    expect(body.notice).toMatch(/not available/i);
    expect(body.notice).not.toBe(LIVE_DEX_UNAVAILABLE);
    expect(body.error).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("nope");
  });
});

describe("DEX upstream gate", () => {
  it("honours Retry-After inside a bound, collapses concurrent loads, and recovers", async () => {
    let now = 1_000_000;
    setDexClockForTests(() => now);
    expect(dexBackoffMs("30", now)).toBe(30_000);
    expect(dexBackoffMs("99999", now)).toBe(600_000);
    expect(dexBackoffMs("0", now)).toBe(1_000);
    const when = new Date(now + 45_000).toUTCString();
    expect(dexBackoffMs(when, now)).toBe(45_000);

    let calls = 0;
    let release: ((value: { ok: true; data: string; at: string }) => void) | null = null;
    const first = loadDexKey("list", () => {
      calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const second = loadDexKey("list", () => {
      calls += 1;
      return Promise.resolve({ ok: true as const, data: "other", at: "nope" });
    });
    expect(calls).toBe(1);
    release?.({ ok: true, data: "pepe", at: "2026-11-29T00:00:00.000Z" });
    await expect(first).resolves.toMatchObject({ kind: "fresh", data: "pepe" });
    await expect(second).resolves.toMatchObject({ kind: "fresh", data: "pepe" });

    const limited = await loadDexKey("list", async () => ({ ok: false as const, status: 429, retryAfter: "30" }));
    expect(limited).toMatchObject({ kind: "stale", data: "pepe", at: "2026-11-29T00:00:00.000Z" });
    let follow = 0;
    await loadDexKey("list", async () => {
      follow += 1;
      return { ok: true as const, data: "new", at: "later" };
    });
    expect(follow).toBe(0);
    now += 30_000;
    const recovered = await loadDexKey("list", async () => ({ ok: true as const, data: "new", at: "2026-11-29T00:00:30.000Z" }));
    expect(recovered).toMatchObject({ kind: "fresh", data: "new" });
  });

  it("a 400 for one id does not replace another id, and 500 or timeout keeps that id's last good copy", async () => {
    let now = 5_000_000;
    setDexClockForTests(() => now);
    await loadDexKey("id:pepe", async () => ({ ok: true as const, data: { symbol: "PEPE" }, at: "2026-11-29T00:00:00.000Z" }), {
      clientInput: true,
    });
    const missing = await loadDexKey(
      "id:not-a-real",
      async () => ({ ok: false as const, status: 400, clientError: true }),
      { clientInput: true }
    );
    expect(missing.kind).toBe("missing");
    const down = await loadDexKey("id:pepe", async () => ({ ok: false as const, status: 500 }), { clientInput: true });
    expect(down).toMatchObject({ kind: "stale", data: { symbol: "PEPE" } });
    const badAgain = await loadDexKey(
      "id:not-a-real",
      async () => {
        throw new Error("should not run while the negative cache holds");
      },
      { clientInput: true }
    );
    expect(badAgain.kind).toBe("missing");
    now += 2_000;
    const timed = await loadDexKey(
      "id:pepe",
      async () => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      },
      { clientInput: true }
    );
    expect(timed).toMatchObject({ kind: "stale", data: { symbol: "PEPE" } });
  });
});
