import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { getMetalsSpot } = vi.hoisted(() => ({
  getMetalsSpot: vi.fn(),
}));

vi.mock("@/lib/metals", () => ({ getMetalsSpot }));

import { GET } from "./route";

describe("GET /api/tickers/quote metal price", () => {
  beforeEach(() => {
    getMetalsSpot.mockReset();
  });

  it("returns null when the USD feed is live and no NZ$ rate is sourced", async () => {
    getMetalsSpot.mockResolvedValue({
      gold: { usdPerOz: 3795.15, nzdPerOz: 0 },
      silver: { usdPerOz: 46.35, nzdPerOz: 0 },
      live: true,
      fxLive: false,
      asOf: "2026-12-07T18:15:20.000Z",
      quotedAt: "2026-12-07T18:15:20.000Z",
    });
    const res = await GET(new Request("http://x/api/tickers/quote?symbol=GOLD&type=metal"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.data.price).toBeNull();
    expect(body.data.currency).toBeNull();
    expect(body.data.price).not.toBe(0);

    const silver = await GET(new Request("http://x/api/tickers/quote?symbol=SILVER&type=metal"));
    const silverBody = await silver.json();
    expect(silverBody.data.price).toBeNull();
  });

  it("returns the sourced NZ$/oz when the rate is present", async () => {
    getMetalsSpot.mockResolvedValue({
      gold: { usdPerOz: 3795.15, nzdPerOz: 7054.05 },
      silver: { usdPerOz: 46.35, nzdPerOz: 86.15 },
      live: true,
      fxLive: true,
      asOf: "2026-12-07T18:15:20.000Z",
      quotedAt: "2026-12-07T18:15:20.000Z",
    });
    const res = await GET(new Request("http://x/api/tickers/quote?symbol=GOLD&type=metal"));
    const body = await res.json();
    expect(body.data.price).toBe(7054.05);
    expect(body.data.currency).toBe("NZD");
  });
});
