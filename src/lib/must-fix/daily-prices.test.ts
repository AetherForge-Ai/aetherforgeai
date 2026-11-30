import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { signalRowFromPick } from "@/lib/chat-signals";
import { dailyPriceDirectory } from "@/lib/daily-price-directory";
import {
  absorbHistoryPage,
  appendDailyClose,
  boardToComparison,
  buildSessionBoard,
  captureDailyCloses,
  comparisonCsv,
  createHistoryReadState,
  creditReceiptSymbol,
  creditsChargedToday,
  dailyPricesLogLine,
  exactBars,
  HISTORY_PAGE_SIZE,
  idemKey,
  isCreditReceipt,
  joinClosesAndPredictions,
  memoryDailyPriceStore,
  predictionsFromReports,
  sessionTableText,
  sessionTickerFromEquityQuotes,
  type DailyCloseRow,
  type DailyPriceFeed,
} from "@/lib/daily-price-history";
import {
  CAPTURE_SLOTS,
  DAILY_PRICE_CRON_UTC_EARLY,
  DAILY_PRICE_CRON_UTC_LATE,
  isAucklandCaptureWindow,
  lastCompletedSessionDate,
  latestAucklandCapture,
  utcForAuckland,
} from "@/lib/daily-price-schedule";
import { DEFAULT_CAPTURE_BUDGET, DEFAULT_DAILY_CREDIT_CEILING } from "@/lib/daily-price-capture";
import { DAILY_PRICE_FEEDS, DATA_LICENCE_REVIEW, historyStoreAllowed } from "@/lib/daily-price-sources";
import { PUBLIC_EQUITY_SOURCE } from "@/lib/data-sources";
import { tapeCloseIsPreviousSession } from "@/lib/market-freshness";
import { barsFromTwelveValues, canReadTwelveData, isTwelveRateLimit, loadTwelveDailyBars, loadTwelveDailyBatch, parseTwelveBatch, redactSecret, twelveErrorsOnBatch, TWELVE_DATA_SOURCE, TwelveCallError, TwelveRateLimit } from "@/lib/daily-price-twelve";
// @ts-expect-error plain script
import { dailyPricesOnTime } from "../../../scripts/cron-watchdog.mjs";
import { DAILY_PRICE_CLOSE } from "@/lib/schema/daily-price-history.schema";
import { DOW_JONES_TICKERS, entriesForExchange } from "@/lib/market-intel";
// @ts-expect-error plain script
import { latestAucklandCapture as watchdogCapture } from "../../../scripts/cron-watchdog.mjs";

const read = (path: string) => readFileSync(path, "utf8");

const FIXTURE: DailyPriceFeed = {
  id: "fixture",
  licence: "allowed",
  markets: ["NZX"],
  usedBy: "test",
  note: "In-memory bars for the capture tests.",
};

function row(over: Partial<DailyCloseRow> = {}): DailyCloseRow {
  return {
    date: "2026-07-14",
    market: "NZX",
    symbol: "FPH.NZ",
    close: 36.8,
    change: 0.4,
    source: "fixture",
    captured_at: "2026-07-14T18:07:00.000Z",
    ...over,
  };
}

describe("DAILY-PRICES-1 append-only history", () => {
  it("a second capture for the same date and symbol does not add a row", async () => {
    const store = memoryDailyPriceStore();
    const feeds = [FIXTURE];
    expect(await appendDailyClose(store, row(), feeds)).toBe("inserted");
    expect(await appendDailyClose(store, row({ captured_at: "2026-07-15T18:07:00.000Z" }), feeds)).toBe("exists");
    expect(await store.list()).toHaveLength(1);
  });

  it("a rerun with a different close leaves the stored close in place", async () => {
    const store = memoryDailyPriceStore();
    const feeds = [FIXTURE];
    await appendDailyClose(store, row({ close: 36.8 }), feeds);
    expect(await appendDailyClose(store, row({ close: 99 }), feeds)).toBe("exists");
    expect((await store.list())[0].close).toBe(36.8);
    const server = read("src/lib/daily-price-history.server.ts");
    expect(server).not.toMatch(/updateRecord|deleteRecord/);
  });

  it("rejects a directory seed and an unconfirmed feed", async () => {
    const store = memoryDailyPriceStore();
    expect(historyStoreAllowed("yahoo-finance")).toBe(false);
    expect(historyStoreAllowed("twelve-data")).toBe(true);
    expect(await appendDailyClose(store, row({ source: "yahoo-finance" }), DAILY_PRICE_FEEDS)).toBe("rejected");
    expect(await appendDailyClose(store, row({ source: "universe-seed", close: 36.8 }), [FIXTURE])).toBe("rejected");
    expect(await store.list()).toEqual([]);
  });
});

describe("DAILY-PRICES-1 schedule captures from 06:07 through 23:59 Pacific/Auckland", () => {
  it("covers both DST offsets every 20 minutes, including the 2026 changeover days", () => {
    expect(CAPTURE_SLOTS).toHaveLength(54);
    expect(CAPTURE_SLOTS[0]).toEqual({ hour: 6, minute: 7 });
    expect(CAPTURE_SLOTS[CAPTURE_SLOTS.length - 1]).toEqual({ hour: 23, minute: 47 });
    expect(CAPTURE_SLOTS.every((slot) => slot.minute === 7 || slot.minute === 27 || slot.minute === 47)).toBe(true);
    expect(DAILY_PRICE_CRON_UTC_LATE).toBe("7,27,47 17-23 * * *");
    expect(DAILY_PRICE_CRON_UTC_EARLY).toBe("7,27,47 0-10 * * *");
    expect(DAILY_PRICE_CRON_UTC_LATE).not.toMatch(/\b0,|\b15,/);
    expect(utcForAuckland(2026, 1, 15, 6, 7)?.toISOString()).toBe("2026-01-14T17:07:00.000Z");
    expect(utcForAuckland(2026, 1, 15, 7, 7)?.toISOString()).toBe("2026-01-14T18:07:00.000Z");
    expect(utcForAuckland(2026, 7, 15, 6, 7)?.toISOString()).toBe("2026-07-14T18:07:00.000Z");
    expect(utcForAuckland(2026, 7, 15, 7, 7)?.toISOString()).toBe("2026-07-14T19:07:00.000Z");
    expect(utcForAuckland(2026, 4, 5, 6, 7)?.toISOString()).toBe("2026-04-04T18:07:00.000Z");
    expect(utcForAuckland(2026, 9, 27, 6, 7)?.toISOString()).toBe("2026-09-26T17:07:00.000Z");
    const summer = utcForAuckland(2026, 1, 15, 6, 7)!;
    const winter = utcForAuckland(2026, 7, 15, 6, 7)!;
    expect(isAucklandCaptureWindow(summer)).toBe(true);
    expect(isAucklandCaptureWindow(winter)).toBe(true);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 1, 15, 7, 8)!)).toBe(true);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 1, 15, 18, 30)!)).toBe(true);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 1, 15, 23, 59)!)).toBe(true);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 7, 15, 22, 7)!)).toBe(true);
    expect(isAucklandCaptureWindow(new Date(summer.getTime() - 60 * 60 * 1000))).toBe(false);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 1, 15, 6, 6)!)).toBe(false);
    expect(isAucklandCaptureWindow(utcForAuckland(2026, 1, 16, 0, 30)!)).toBe(false);
    expect(latestAucklandCapture(new Date("2026-01-15T06:30:00+13:00"))?.toISOString()).toBe("2026-01-14T17:27:00.000Z");
    expect(latestAucklandCapture(new Date("2026-07-15T06:30:00+12:00"))?.toISOString()).toBe("2026-07-14T18:27:00.000Z");
    expect(latestAucklandCapture(new Date("2026-01-15T22:40:00+13:00"))?.toISOString()).toBe("2026-01-15T09:27:00.000Z");
    expect(latestAucklandCapture(new Date("2026-07-15T22:40:00+12:00"))?.toISOString()).toBe("2026-07-15T10:27:00.000Z");
  });

  it("the workflow schedules the day and does not retry a timeout", () => {
    const yml = read(".github/workflows/cron.yml");
    expect(yml).toContain(`- cron: "${DAILY_PRICE_CRON_UTC_LATE}"`);
    expect(yml).toContain(`- cron: "${DAILY_PRICE_CRON_UTC_EARLY}"`);
    const daily = yml.slice(yml.indexOf("  daily-prices:"));
    expect(daily).not.toContain("--retry-all-errors");
    expect(daily).not.toContain("--retry ");
    expect(daily).toContain("--max-time 75");
    expect(daily).toContain('"$code" -ne 6');
    expect(daily).toContain('"$code" -ne 7');
    expect(daily).toContain('"$code" -ne 35');
    expect(daily).toContain("not a connection failure");
    expect(daily).toContain("[daily-prices] ran=");
    expect(daily).not.toContain('{"force":true}');
    expect(daily).toContain("BODY='{}'");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("stored.creditsToday + report.credits");
    expect(yml).toContain("group: daily-prices");
    expect(yml).toContain("cancel-in-progress: false");
    expect(yml).toContain("/api/cron/daily-prices");
    expect(yml).toContain('x-cron-secret: ${CRON_SECRET}');
    expect(yml).not.toMatch(/\?key=/);
    expect(read("wrangler.jsonc")).not.toContain("crons");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("presentedHeaderCronSecret");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("fetchTwelveDailyBatch");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("redactSecret(message, marketDataApiKey())");
    expect(read("src/app/api/cron/daily-prices/route.ts")).not.toMatch(/acquireDailyPriceRunLock|daily_price_capture_lock/);
    expect(read("src/app/api/cron/daily-prices/route.ts")).not.toMatch(/finance\.yahoo/);
    expect(read("src/lib/daily-price-twelve.ts")).not.toMatch(/finance\.yahoo/);
  });

  it("the watchdog slot matches the Auckland capture instant", () => {
    for (const iso of ["2026-01-15T06:30:00+13:00", "2026-07-15T06:30:00+12:00", "2026-04-05T08:00:00+12:00", "2026-09-27T08:00:00+13:00"]) {
      const now = new Date(iso);
      expect(watchdogCapture(now.getTime())).toBe(latestAucklandCapture(now)?.getTime());
    }
  });

  it("6am Auckland stores the session that has already closed", () => {
    const winter = utcForAuckland(2026, 7, 15, 6, 7)!;
    expect(lastCompletedSessionDate("NZX", winter)).toBe("2026-07-14");
    expect(lastCompletedSessionDate("ASX", winter)).toBe("2026-07-14");
    expect(lastCompletedSessionDate("DOW", winter)).toBe("2026-07-13");
    expect(lastCompletedSessionDate("NASDAQ", winter)).toBe("2026-07-13");
    const summer = utcForAuckland(2026, 1, 15, 6, 7)!;
    expect(lastCompletedSessionDate("NZX", summer)).toBe("2026-01-14");
    expect(lastCompletedSessionDate("DOW", summer)).toBe("2026-01-13");
  });
});

describe("DAILY-PRICES-1 comparison and gaps", () => {
  it("lines a stored close up with the report pick and leaves a missing close empty", () => {
    const call = { horizon: "7-day", range: "", oddsPct: 60, killPrice: 1, realizedVolPct: 10, bear: [1, 2] as [number, number], base: [38, 40] as [number, number], bull: [3, 4] as [number, number] };
    const asOf = "2026-01-14T01:00:00.000Z";
    const signal = signalRowFromPick({ ticker: "FPH.NZ", name: "Fisher & Paykel Healthcare", price: 36.8, signal: "Strong Buy", sentiment: 80, call }, asOf, "stock");
    expect(signal?.predictedPrice).toBe(39);
    const predictions = predictionsFromReports([{ bot: "stock", generatedAt: asOf, payload: { tickers: [{ ticker: "FPH.NZ", name: "Fisher & Paykel Healthcare", price: 36.8, signal: "Strong Buy", sentiment: 80, call }] } }]);
    expect(predictions).toHaveLength(1);
    expect(predictions[0]).toMatchObject({ symbol: "FPH.NZ", label: "Strong Buy", predictedPrice: 39, date: "2026-01-14", origin: "report" });
    const lines = joinClosesAndPredictions(
      [{ date: "2026-01-14", market: "NZX", symbol: "FPH.NZ", close: 36.8, change: 0.2, source: "fixture", captured_at: "2026-01-14T17:07:00.000Z" }],
      [
        predictions[0],
        { date: "2026-01-14", market: "NZX", symbol: "AIR.NZ", label: "Sell", predictedPrice: 0.9, origin: "report", asOf },
      ]
    );
    const fph = lines.find((line) => line.symbol === "FPH.NZ");
    const air = lines.find((line) => line.symbol === "AIR.NZ");
    expect(fph).toMatchObject({ close: 36.8, predictedPrice: 39, label: "Strong Buy" });
    expect(air?.close).toBeNull();
    expect(air?.predictedPrice).toBe(0.9);
    expect(comparisonCsv(lines)).toContain("FPH.NZ");
    const csv = comparisonCsv([air!]);
    expect(csv.split("\n")[1].split(",")[3]).toBe("");
    expect(csv.split("\n")[1].split(",")[4]).toBe("");
  });

  it("a missing feed does not copy an earlier close or invent a bar", async () => {
    expect(exactBars([{ date: "2026-07-13", close: 100 }], ["2026-07-14"])).toEqual([]);
    expect(exactBars([{ date: "2026-07-14", close: null }, { date: "2026-07-13", close: 99 }], ["2026-07-14"])).toEqual([]);
    const now = utcForAuckland(2026, 7, 15, 6, 7)!;
    const store = memoryDailyPriceStore();
    const report = await captureDailyCloses({
      now,
      store,
      feeds: [FIXTURE],
      names: [
        { market: "NZX", symbol: "^NZ50", name: "S&P/NZX 50", role: "index" },
        { market: "NZX", symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" },
      ],
      readFeed: async (_feed, _market, symbol) => (symbol === "^NZ50" ? null : [{ date: "2026-07-13", close: 36.8 }]),
    });
    expect(report.inserted).toBe(0);
    expect(report.gaps).toBeGreaterThan(0);
    expect(await store.list()).toEqual([]);
    const board = buildSessionBoard({
      now,
      rows: [],
      names: [{ market: "NZX", symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" }],
    });
    expect(board[0].close).toBeNull();
    expect(board[0].date).toBe("2026-07-14");
    const mixed = buildSessionBoard({
      now,
      rows: [
        { date: "2026-07-14", market: "NZX", symbol: "^NZ50", close: 12000, change: 1, source: "fixture", captured_at: "2026-07-14T18:07:00.000Z" },
        { date: "2026-07-13", market: "NZX", symbol: "FPH.NZ", close: 36, change: 1, source: "fixture", captured_at: "2026-07-13T18:07:00.000Z" },
      ],
      names: [
        { market: "NZX", symbol: "^NZ50", name: "S&P/NZX 50", role: "index" },
        { market: "NZX", symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" },
      ],
    });
    expect(mixed[0].close).toBe(12000);
    expect(mixed[1]).toMatchObject({ date: "2026-07-13", sessionDate: "2026-07-14", close: 36, change: 1, source: "fixture" });
    expect(mixed[1].closeNote).toBe("13 Jul 2026");
  });

  it("stores Twelve Data bars and refuses Yahoo", async () => {
    expect(DAILY_PRICE_FEEDS.find((feed) => feed.id === "twelve-data")?.note).toBe("approved by Lukas 15 Nov 2026");
    expect(DAILY_PRICE_FEEDS.find((feed) => feed.id === "yahoo-finance")?.licence).toBe("unconfirmed");
    const store = memoryDailyPriceStore();
    const called: string[] = [];
    const now = utcForAuckland(2026, 1, 15, 6, 7)!;
    const report = await captureDailyCloses({
      now,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [{ market: "NZX", symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" }],
      readFeed: async (feed) => {
        called.push(feed.id);
        return [{ date: "2026-01-14", close: 36.8, change: 0.4 }];
      },
    });
    expect(called).toEqual(["twelve-data"]);
    expect(report.skipped.map((skip) => skip.source)).toContain("yahoo-finance");
    expect(report.skipped.find((skip) => skip.source === "yahoo-finance")?.reason).toBe(DATA_LICENCE_REVIEW);
    expect(report.inserted).toBe(1);
    expect((await store.list()).find((entry) => entry.symbol === "FPH.NZ")).toMatchObject({ source: "twelve-data", close: 36.8, symbol: "FPH.NZ" });
    expect(await appendDailyClose(store, row({ source: "yahoo-finance", date: "2026-01-13" }), DAILY_PRICE_FEEDS)).toBe("rejected");
    expect((await store.list()).filter((entry) => !isCreditReceipt(entry.symbol))).toHaveLength(1);
  });

  it("a missing Twelve Data key stores nothing and does not call the feed", async () => {
    expect(canReadTwelveData({})).toBe(false);
    expect(canReadTwelveData({ MARKET_DATA_API_KEY: "   " })).toBe(false);
    const fetchImpl = async () => ({ values: [{ datetime: "2026-01-14", close: "36.8" }] });
    const barred = await loadTwelveDailyBars({
      symbol: "FPH.NZ",
      market: "NZX",
      dates: ["2026-01-14"],
      env: {},
      fetchImpl,
    });
    expect(barred).toBeNull();
    const store = memoryDailyPriceStore();
    const report = await captureDailyCloses({
      now: utcForAuckland(2026, 1, 15, 6, 7)!,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [{ market: "NZX", symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" }],
      readFeed: async (feed, market, symbol, dates) => {
        if (feed.id !== "twelve-data") return null;
        return loadTwelveDailyBars({ symbol, market, dates, env: {}, fetchImpl });
      },
    });
    expect(report.inserted).toBe(0);
    expect(await store.list()).toEqual([]);
    expect(read("src/app/markets/daily-prices/page.tsx")).toContain("canReadTwelveData");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("canReadTwelveData");
  });

  it("parses Twelve Data daily bars without copying a missing day or keeping the key", async () => {
    const key = "secret-key-value";
    expect(redactSecret(`upstream said ${key}`, key)).not.toContain(key);
    let seen = "";
    const bars = await loadTwelveDailyBars({
      symbol: "FPH.NZ",
      market: "NZX",
      dates: ["2026-01-13", "2026-01-14", "2026-01-15"],
      env: { MARKET_DATA_API_KEY: key },
      fetchImpl: async (req) => {
        seen = req.apiKey;
        expect(req.url).toContain("https://api.twelvedata.com/time_series?");
        expect(req.url).toContain("interval=1day");
        expect(req.symbol).toBe("FPH");
        expect(req.country).toBe("New Zealand");
        return {
          values: [
            { datetime: "2026-01-13", close: "36.4" },
            { datetime: "2026-01-14", close: "36.8" },
            { datetime: "2026-01-15", close: "" },
          ],
        };
      },
    });
    expect(seen).toBe(key);
    expect(JSON.stringify(bars)).not.toContain(key);
    expect(bars).toEqual([
      { date: "2026-01-13", close: 36.4, change: null },
      { date: "2026-01-14", close: 36.8, change: 0.4 },
    ]);
    expect(barsFromTwelveValues([{ datetime: "2026-01-13", close: "1" }], ["2026-01-14"])).toEqual([]);
    const index = await loadTwelveDailyBars({
      symbol: "^NZ50",
      market: "NZX",
      dates: ["2026-01-14"],
      env: { MARKET_DATA_API_KEY: key },
      fetchImpl: async (req) => {
        expect(req.symbol).toBe("NZ50");
        expect(req.country).toBe("New Zealand");
        return { values: [{ datetime: "2026-01-14", close: "12000" }] };
      },
    });
    expect(index).toEqual([{ date: "2026-01-14", close: 12000, change: null }]);
  });

  it("uses the constituent lists already in the repo and not their seed prices", () => {
    const directory = dailyPriceDirectory();
    expect(directory.find((row) => row.market === "NZX" && row.role === "index")?.symbol).toBe("^NZ50");
    expect(directory.find((row) => row.market === "ASX" && row.role === "index")?.symbol).toBe("^AXJO");
    expect(directory.find((row) => row.market === "DOW" && row.role === "index")?.symbol).toBe("^DJI");
    expect(directory.find((row) => row.market === "NASDAQ" && row.role === "index")?.symbol).toBe("^IXIC");
    for (const market of ["NZX", "ASX", "DOW", "NASDAQ"] as const) {
      const listed = directory.filter((row) => row.market === market && row.role === "constituent").map((row) => row.symbol);
      expect(listed).toEqual(entriesForExchange(market).map((entry) => entry.ticker.toUpperCase()));
      expect(listed.length).toBeGreaterThan(0);
    }
    for (const symbol of directory.filter((row) => row.market === "DOW" && row.role === "constituent").map((row) => row.symbol)) {
      expect(DOW_JONES_TICKERS.has(symbol)).toBe(true);
    }
    expect(read("src/lib/daily-price-directory.ts")).not.toContain("basePrice");
    expect(read("src/lib/daily-price-history.ts")).not.toContain("basePrice");
    expect(read("src/lib/daily-price-history.ts")).not.toContain("closeOnOrBefore");
    expect(read("src/app/markets/daily-prices/page.tsx")).toContain("HISTORY_UNAVAILABLE");
    expect(read("src/lib/daily-price-history.ts")).toContain('export const HISTORY_UNAVAILABLE = "history unavailable"');
    expect(read("src/components/dashboard/MarketsPageContent.tsx")).toContain('href="/markets/daily-prices"');
  });

  it("the table definition is the one Lukas has to create; the flag defaults off", () => {
    expect(DAILY_PRICE_CLOSE.table).toBe("daily_price_close");
    expect(DAILY_PRICE_CLOSE.fields.map((field) => field.name)).toEqual([
      "date",
      "market",
      "symbol",
      "close",
      "change",
      "source",
      "captured_at",
      "idem_key",
    ]);
    expect(DAILY_PRICE_CLOSE.flag).toBe("DAILY_PRICE_HISTORY_TABLE=on");
    expect(DAILY_PRICE_CLOSE.indexes[0]).toEqual({ fields: ["idem_key"], unique: true });
    expect(read("src/lib/schema/daily-price-history.schema.ts")).not.toContain("DAILY_PRICE_CAPTURE_LOCK");
    expect(read("src/lib/daily-price-history.server.ts")).toContain("dailyPriceHistoryEnabled");
    expect(read("src/lib/daily-price-history.server.ts")).not.toMatch(/migrate|CREATE TABLE|editRecordById|updateRecord|deleteRecord/i);
  });

  it("paces Twelve Data, fetches indexes first, and skips a symbol that is already stored", async () => {
    const now = utcForAuckland(2026, 1, 15, 6, 7)!;
    const names = [
      { market: "NZX" as const, symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" as const },
      { market: "NZX" as const, symbol: "AIR.NZ", name: "Air New Zealand", role: "constituent" as const },
      { market: "NZX" as const, symbol: "^NZ50", name: "S&P/NZX 50", role: "index" as const },
    ];
    let clock = 0;
    const sleeps: number[] = [];
    const called: string[] = [];
    const paced = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      budget: { creditsPerMinute: 1, maxCreditsPerRun: 2, batchSize: 1, budgetMs: 240_000, dailyCreditCeiling: 500 },
      nowMs: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      readFeed: async (_feed, _market, symbol) => {
        called.push(symbol);
        return [{ date: "2026-01-14", close: 10, change: null }];
      },
    });
    expect(called).toEqual(["^NZ50", "AIR.NZ"]);
    expect(paced.deferred).toBe(1);
    expect(paced.credits).toBe(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(60_000);
    expect(paced.inserted).toBe(2);

    let fetched = 0;
    const skipped = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names: [names[2]],
      sessions: 1,
      storedKeys: new Set([idemKey("2026-01-14", "NZX", "^NZ50")]),
      readFeed: async () => {
        fetched += 1;
        return [{ date: "2026-01-14", close: 10, change: null }];
      },
    });
    expect(fetched).toBe(0);
    expect(skipped.inserted).toBe(0);
    expect(skipped.credits).toBe(0);

    const batch = await loadTwelveDailyBatch({
      names: [
        { symbol: "FPH.NZ", market: "NZX" },
        { symbol: "AIR.NZ", market: "NZX" },
      ],
      dates: ["2026-01-14"],
      env: { MARKET_DATA_API_KEY: "batch-key" },
      fetchImpl: async (req) => {
        expect(req.symbols).toEqual(["FPH", "AIR"]);
        expect(req.url).not.toContain("finance.yahoo");
        expect(JSON.stringify(req.symbols)).not.toContain("batch-key");
        return {
          FPH: { values: [{ datetime: "2026-01-14", close: "36.8" }] },
          AIR: { status: "error", code: 404 },
        };
      },
    });
    expect(batch.get("FPH.NZ")).toEqual([{ date: "2026-01-14", close: 36.8, change: null }]);
    expect(batch.get("AIR.NZ")).toBeNull();
    expect(parseTwelveBatch({ values: [{ datetime: "2026-01-14", close: "1" }] }, [{ internal: "FPH.NZ", provider: "FPH" }], ["2026-01-14"]).get("FPH.NZ")?.[0].close).toBe(1);
  });

  it("reads the newest session when the table has more than 5000 rows", () => {
    const symbols = Array.from({ length: 401 }, (_, index) => `S${index}`);
    const dates = Array.from({ length: 20 }, (_, index) => `2026-06-${String(index + 1).padStart(2, "0")}`);
    const oldestFirst: DailyCloseRow[] = [];
    for (const date of dates) {
      for (const symbol of symbols) {
        oldestFirst.push({
          date,
          market: "NZX",
          symbol,
          close: 1,
          change: null,
          source: "twelve-data",
          captured_at: `${date}T00:00:00.000Z`,
        });
      }
    }
    expect(oldestFirst.length).toBe(8020);
    expect(oldestFirst.slice(0, 5000).some((row) => row.date === dates[19])).toBe(false);
    const newestFirst = [...oldestFirst].reverse();
    const state = createHistoryReadState();
    for (let offset = 0; offset < newestFirst.length; offset += HISTORY_PAGE_SIZE) {
      const page = newestFirst.slice(offset, offset + HISTORY_PAGE_SIZE);
      const step = absorbHistoryPage(state, page, page.length, HISTORY_PAGE_SIZE);
      if (!step.continue) break;
    }
    const newest = state.kept.filter((row) => row.date === dates[19]);
    expect(newest).toHaveLength(401);
    expect(new Set(newest.map((row) => row.symbol)).size).toBe(401);
    expect(state.kept.every((row) => row.date === dates[19])).toBe(true);

    const split = createHistoryReadState();
    const session = ["A", "B", "C"].map((symbol) => ({
      date: "2026-07-14",
      market: "NZX" as const,
      symbol,
      close: 1,
      change: null,
      source: "twelve-data",
      captured_at: "2026-07-14T18:00:00.000Z",
    }));
    const older = { ...session[0], date: "2026-07-13", symbol: "A" };
    expect(absorbHistoryPage(split, session.slice(0, 2), 2, 2).continue).toBe(true);
    absorbHistoryPage(split, [session[2], older], 2, 2);
    expect(split.kept.map((row) => row.symbol)).toEqual(["A", "B", "C"]);
  });

  it("stops the queue when Twelve Data returns a credit limit", async () => {
    expect(isTwelveRateLimit(null, 429)).toBe(true);
    expect(isTwelveRateLimit({ code: 429, message: "You have run out of API credits for the current minute.", status: "error" })).toBe(true);
    expect(isTwelveRateLimit({ code: 400, message: "symbol not found", status: "error" })).toBe(false);
    await expect(loadTwelveDailyBatch({
      names: [{ symbol: "FPH.NZ", market: "NZX" }],
      dates: ["2026-01-14"],
      env: { MARKET_DATA_API_KEY: "secret-key-value" },
      fetchImpl: async () => ({ code: 429, message: "You have run out of API credits", status: "error" }),
    })).rejects.toBeInstanceOf(TwelveRateLimit);
    const names = [
      { market: "NZX" as const, symbol: "^NZ50", name: "S&P/NZX 50", role: "index" as const },
      { market: "NZX" as const, symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" as const },
      { market: "NZX" as const, symbol: "AIR.NZ", name: "Air New Zealand", role: "constituent" as const },
    ];
    let calls = 0;
    const report = await captureDailyCloses({
      now: utcForAuckland(2026, 1, 15, 6, 7)!,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      budget: { creditsPerMinute: 8, maxCreditsPerRun: 32, batchSize: 1, budgetMs: 240_000, dailyCreditCeiling: 500 },
      readBatch: async () => {
        calls += 1;
        throw new TwelveRateLimit("limit secret-key-value");
      },
    });
    expect(calls).toBe(1);
    expect(report.reason).toBe("rate-limited");
    expect(report.deferred).toBe(names.length);
    expect(report.inserted).toBe(0);
    expect(redactSecret("limit secret-key-value", "secret-key-value")).not.toContain("secret-key-value");
  });

  it("a second look before insert does not write", async () => {
    let finds = 0;
    const stored = row({ date: "2026-07-15" });
    const store = {
      async find() {
        finds += 1;
        return finds === 1 ? null : stored;
      },
      async insert() {
        throw new Error("inserted");
      },
      async list() {
        return [];
      },
    };
    expect(await appendDailyClose(store, stored, [FIXTURE])).toBe("exists");
    expect(finds).toBe(2);
  });

  it("one Auckland day of 20-minute runs stores the full universe under the daily credit ceiling", async () => {
    expect(DEFAULT_DAILY_CREDIT_CEILING).toBe(500);
    expect(DEFAULT_CAPTURE_BUDGET.maxCreditsPerRun).toBe(8);
    expect(DEFAULT_CAPTURE_BUDGET.creditsPerMinute).toBe(8);
    expect(DEFAULT_CAPTURE_BUDGET.budgetMs).toBe(60_000);
    const names = dailyPriceDirectory();
    expect(names.length).toBeGreaterThan(24);
    const morning = CAPTURE_SLOTS.map((slot) => utcForAuckland(2026, 1, 15, slot.hour, slot.minute)!);
    expect(morning).toHaveLength(54);
    expect(isAucklandCaptureWindow(morning[0])).toBe(true);
    expect(isAucklandCaptureWindow(morning[morning.length - 1])).toBe(true);
    const store = memoryDailyPriceStore();
    const budget = { ...DEFAULT_CAPTURE_BUDGET };
    let clock = morning[0].getTime();
    const attempts = new Map<string, number>();
    for (const slot of CAPTURE_SLOTS) {
      const at = utcForAuckland(2026, 1, 15, slot.hour, slot.minute)!;
      if (at.getTime() > clock) clock = at.getTime();
      const started = clock;
      const now = new Date(clock);
      const rows = await store.list();
      const storedKeys = new Set(rows.filter((entry) => !isCreditReceipt(entry.symbol)).map((entry) => idemKey(entry.date, entry.market, entry.symbol)));
      const fail = slot.hour < 16 || (slot.hour === 16 && slot.minute < 45);
      const report = await captureDailyCloses({
        now,
        store,
        feeds: DAILY_PRICE_FEEDS,
        names,
        sessions: 1,
        storedKeys,
        creditsAlreadyUsed: creditsChargedToday(rows, now),
        budget,
        nowMs: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        readBatch: async (_feed, work, dates) => {
          for (const name of work) attempts.set(name.symbol, (attempts.get(name.symbol) ?? 0) + 1);
          if (fail) throw new TwelveCallError("timeout", null);
          return new Map(work.map((name) => [name.symbol.toUpperCase(), dates.map((date) => ({ date, close: 10, change: null }))]));
        },
      });
      expect(clock - started).toBeLessThanOrEqual(budget.budgetMs);
      expect(report.credits).toBeLessThanOrEqual(budget.maxCreditsPerRun);
      expect(creditsChargedToday(await store.list(), now)).toBeLessThanOrEqual(budget.dailyCreditCeiling);
    }
    const end = morning[morning.length - 1];
    const dayRows = await store.list();
    const charged = creditsChargedToday(dayRows, end);
    expect(charged).toBeGreaterThan(0);
    expect(charged).toBeLessThanOrEqual(500);
    expect(dayRows.some((entry) => isCreditReceipt(entry.symbol))).toBe(true);
    expect(dayRows.some((entry) => !isCreditReceipt(entry.symbol))).toBe(true);
    expect([...attempts.values()].some((count) => count >= 2)).toBe(true);
    let bound = false;
    for (let extra = 0; extra < 20; extra++) {
      const rows = await store.list();
      const creditsToday = creditsChargedToday(rows, end);
      const storedKeys = new Set(rows.filter((entry) => !isCreditReceipt(entry.symbol)).map((entry) => idemKey(entry.date, entry.market, entry.symbol)));
      const report = await captureDailyCloses({
        now: end,
        force: true,
        store,
        feeds: DAILY_PRICE_FEEDS,
        names,
        sessions: 1,
        storedKeys,
        creditsAlreadyUsed: creditsToday,
        budget,
        nowMs: () => end.getTime(),
        sleep: async () => {},
        readBatch: async () => {
          throw new TwelveCallError("http", 401);
        },
      });
      expect(creditsChargedToday(await store.list(), end)).toBeLessThanOrEqual(500);
      if (creditsToday >= 500) {
        expect(report.credits).toBe(0);
        expect(report.deferred).toBeGreaterThan(0);
        bound = true;
        break;
      }
    }
    expect(bound).toBe(true);
    expect(creditsChargedToday(await store.list(), end)).toBe(500);

    const stable = utcForAuckland(2026, 1, 15, 6, 7)!;
    const book = memoryDailyPriceStore();
    const called = new Set<string>();
    for (let run = 0; run < 60 && called.size < names.length; run++) {
      const rows = await book.list();
      const storedKeys = new Set(rows.filter((entry) => !isCreditReceipt(entry.symbol)).map((entry) => idemKey(entry.date, entry.market, entry.symbol)));
      const report = await captureDailyCloses({
        now: stable,
        store: book,
        feeds: DAILY_PRICE_FEEDS,
        names,
        sessions: 1,
        storedKeys,
        creditsAlreadyUsed: creditsChargedToday(rows, stable),
        budget,
        nowMs: () => stable.getTime(),
        sleep: async () => {},
        readFeed: async (_feed, _market, symbol, dates) => {
          called.add(symbol);
          return dates.map((date) => ({ date, close: 10, change: null }));
        },
      });
      expect(report.credits).toBeLessThanOrEqual(budget.maxCreditsPerRun);
      expect(creditsChargedToday(await book.list(), stable)).toBeLessThanOrEqual(budget.dailyCreditCeiling);
    }
    expect(called.size).toBe(names.length);
    const storedBook = await book.list();
    expect(creditsChargedToday(storedBook, stable)).toBe(names.length);
    expect(storedBook.filter((entry) => !isCreditReceipt(entry.symbol))).toHaveLength(names.length);
    const done = new Set(storedBook.filter((entry) => !isCreditReceipt(entry.symbol)).map((entry) => idemKey(entry.date, entry.market, entry.symbol)));
    let after = 0;
    const quiet = await captureDailyCloses({
      now: stable,
      store: book,
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      storedKeys: done,
      creditsAlreadyUsed: creditsChargedToday(await book.list(), stable),
      budget,
      readFeed: async () => {
        after += 1;
        return [];
      },
    });
    expect(after).toBe(0);
    expect(quiet.credits).toBe(0);
    expect(quiet.reason).toBe("complete");
    expect(quiet.complete).toBe(true);

    let blocked = 0;
    const capped = await captureDailyCloses({
      now: morning[0],
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names: names.slice(0, 3),
      sessions: 1,
      creditsAlreadyUsed: 500,
      budget,
      readFeed: async () => {
        blocked += 1;
        return [{ date: "2026-01-14", close: 1, change: null }];
      },
    });
    expect(blocked).toBe(0);
    expect(capped.credits).toBe(0);
    expect(capped.deferred).toBe(3);
  }, 20_000);
});

function nzName(symbol: string) {
  return { market: "NZX" as const, symbol, name: symbol, role: "constituent" as const };
}

describe("DAILY-PRICES-CAPTURE-1 late fires, errors, and the 60s budget", () => {
  it("a late fire on the same Auckland day captures that day's close", async () => {
    const now = utcForAuckland(2026, 1, 15, 18, 30)!;
    expect(isAucklandCaptureWindow(now)).toBe(true);
    expect(lastCompletedSessionDate("NZX", now)).toBe("2026-01-15");
    const store = memoryDailyPriceStore();
    const report = await captureDailyCloses({
      now,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ")],
      sessions: 1,
      readBatch: async () => new Map([["AIR.NZ", [{ date: "2026-01-15", close: 0.62, change: null }]]]),
    });
    expect(report.ran).toBe(true);
    expect(report.inserted).toBe(1);
    expect(report.credits).toBe(1);
    expect((await store.list())[0]).toMatchObject({ date: "2026-01-15", symbol: "AIR.NZ", close: 0.62 });
  });

  it("a next-day fire does not backfill a session that has not closed", async () => {
    const overnight = utcForAuckland(2026, 1, 16, 0, 30)!;
    expect(isAucklandCaptureWindow(overnight)).toBe(false);
    const store = memoryDailyPriceStore();
    let calls = 0;
    const skipped = await captureDailyCloses({
      now: overnight,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ")],
      sessions: 1,
      readBatch: async () => {
        calls += 1;
        return new Map();
      },
    });
    expect(skipped.ran).toBe(false);
    expect(skipped.reason).toBe("outside-auckland-window");
    expect(skipped.inserted).toBe(0);
    expect(skipped.credits).toBe(0);
    expect(calls).toBe(0);
    expect(await store.list()).toEqual([]);

    const morning = utcForAuckland(2026, 1, 16, 6, 7)!;
    expect(lastCompletedSessionDate("NZX", morning)).toBe("2026-01-15");
    const report = await captureDailyCloses({
      now: morning,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ")],
      sessions: 1,
      readBatch: async (_feed, _names, dates) => {
        expect(dates).toEqual(["2026-01-15"]);
        return new Map([["AIR.NZ", [{ date: "2026-01-15", close: 0.62, change: null }]]]);
      },
    });
    expect(report.inserted).toBe(1);
    expect((await store.list()).filter((entry) => !isCreditReceipt(entry.symbol)).map((entry) => entry.date)).toEqual(["2026-01-15"]);
  });

  it("force stays inside 06:07–23:59 and a credit receipt is not a price", async () => {
    for (const now of [utcForAuckland(2026, 1, 16, 0, 30)!, utcForAuckland(2026, 1, 16, 5, 59)!]) {
      let calls = 0;
      const report = await captureDailyCloses({
        now,
        force: true,
        store: memoryDailyPriceStore(),
        feeds: DAILY_PRICE_FEEDS,
        names: [nzName("AIR.NZ")],
        sessions: 1,
        readBatch: async () => {
          calls += 1;
          return new Map();
        },
      });
      expect(report.ran).toBe(false);
      expect(report.reason).toBe("outside-auckland-window");
      expect(report.credits).toBe(0);
      expect(calls).toBe(0);
    }
    const inside = utcForAuckland(2026, 1, 15, 18, 30)!;
    const store = memoryDailyPriceStore();
    const forced = await captureDailyCloses({
      now: inside,
      force: true,
      store,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ")],
      sessions: 1,
      nowMs: () => inside.getTime(),
      readBatch: async () => new Map([["AIR.NZ", [{ date: "2026-01-15", close: 0.62, change: null }]]]),
    });
    expect(forced.ran).toBe(true);
    expect(forced.inserted).toBe(1);
    expect(creditsChargedToday(await store.list(), inside)).toBe(1);
    const rows: DailyCloseRow[] = [
      { date: "2026-01-16", market: "NZX", symbol: "#SPENT", close: 1, change: null, source: "twelve-data", captured_at: inside.toISOString() },
      { date: "2026-01-15", market: "NZX", symbol: "AIR.NZ", close: 0.62, change: null, source: "twelve-data", captured_at: inside.toISOString() },
    ];
    const board = buildSessionBoard({ now: inside, rows, names: [nzName("AIR.NZ")] });
    expect(board[0]).toMatchObject({ symbol: "AIR.NZ", date: "2026-01-15", close: 0.62 });
    const state = createHistoryReadState();
    absorbHistoryPage(state, [...rows].sort((a, b) => (a.date < b.date ? 1 : -1)), rows.length, HISTORY_PAGE_SIZE);
    expect(state.kept.map((entry) => entry.symbol)).toEqual(["AIR.NZ"]);
  });

  it("a null or erroring Twelve Data batch is not marked complete and the credits are counted", async () => {
    const now = utcForAuckland(2026, 1, 15, 18, 30)!;
    const names = [nzName("FPH.NZ"), nzName("AIR.NZ")];
    const env = { MARKET_DATA_API_KEY: "secret-key-value" };
    await expect(loadTwelveDailyBatch({
      names,
      dates: ["2026-01-15"],
      env,
      fetchImpl: async () => null,
    })).rejects.toMatchObject({ name: "TwelveCallError", kind: "null", status: null });
    await expect(loadTwelveDailyBatch({
      names: [names[0]],
      dates: ["2026-01-15"],
      env,
      fetchImpl: async () => {
        throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      },
    })).rejects.toMatchObject({ kind: "timeout" });
    const parsed = await loadTwelveDailyBatch({
      names,
      dates: ["2026-01-15"],
      env,
      fetchImpl: async () => {
        return {
          FPH: { values: [{ datetime: "2026-01-15", close: "36.8" }] },
          AIR: { status: "error", code: 401, message: "bad key secret-key-value" },
        };
      },
    });
    expect(parsed.get("FPH.NZ")?.[0].close).toBe(36.8);
    expect(parsed.get("AIR.NZ")).toBeNull();
    expect(twelveErrorsOnBatch(parsed)).toMatchObject({ http: 1, null: 0, timeout: 0, missing: 0, status: 401 });
    expect(JSON.stringify(twelveErrorsOnBatch(parsed))).not.toContain("secret-key-value");

    const errored = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      readBatch: async () => parsed,
    });
    expect(errored.complete).toBe(false);
    expect(errored.reason).not.toBe("complete");
    expect(errored.credits).toBe(2);
    expect(errored.inserted).toBe(1);
    expect(errored.twelveErrors).toMatchObject({ http: 1, status: 401 });
    const line = dailyPricesLogLine(errored);
    expect(line).toContain("ran=true");
    expect(line).toContain("credits=2");
    expect(line).toContain("complete=false");
    expect(line).toContain("twelveErrors=http:1,null:0,timeout:0,missing:0");
    expect(line).toContain("status=401");
    expect(line).not.toContain("secret-key-value");
    expect(dailyPricesOnTime(line)).toBe(true);

    const blank = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      readBatch: async () => {
        throw new TwelveCallError("null", null);
      },
    });
    expect(blank.complete).toBe(false);
    expect(blank.inserted).toBe(0);
    expect(blank.credits).toBe(2);
    expect(blank.twelveErrors.null).toBe(2);
    expect(dailyPricesOnTime(dailyPricesLogLine(blank))).toBe(false);
  });

  it("the budget cutoff returns the remainder as deferred", async () => {
    const now = utcForAuckland(2026, 1, 15, 18, 30)!;
    const names = Array.from({ length: 10 }, (_, index) => nzName(`S${index}.NZ`));
    let clock = 0;
    let calls = 0;
    const budget = { creditsPerMinute: 8, maxCreditsPerRun: 8, batchSize: 8, budgetMs: 60_000, dailyCreditCeiling: 500 };
    const report = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names,
      sessions: 1,
      budget,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readBatch: async (_feed, work) => {
        calls += 1;
        clock = 55_000;
        return new Map(work.map((name) => [name.symbol.toUpperCase(), [{ date: "2026-01-15", close: 1, change: null }]]));
      },
    });
    expect(calls).toBe(1);
    expect(report.credits).toBe(8);
    expect(report.inserted).toBe(8);
    expect(report.deferred).toBe(2);
    expect(report.complete).toBe(false);
    expect(clock).toBeLessThanOrEqual(budget.budgetMs);
    expect(DEFAULT_CAPTURE_BUDGET.budgetMs).toBeLessThanOrEqual(60_000);

    let lateReads = 0;
    let lateCalls = 0;
    const held = await captureDailyCloses({
      now,
      store: memoryDailyPriceStore(),
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("LATE.NZ")],
      sessions: 1,
      budget,
      nowMs: () => {
        lateReads += 1;
        return lateReads === 1 ? 0 : 46_000;
      },
      readBatch: async () => {
        lateCalls += 1;
        return new Map();
      },
    });
    expect(lateCalls).toBe(0);
    expect(held.credits).toBe(0);
    expect(held.deferred).toBe(1);
  });

  it("a new isolate does not reuse receipt symbols and an unrecorded receipt stops the run", async () => {
    const now = utcForAuckland(2026, 1, 15, 18, 30)!;
    const captured = now.toISOString();
    const receiptRow = (symbol: string): DailyCloseRow => ({
      date: "2026-01-15",
      market: "NZX",
      symbol,
      close: 1,
      change: null,
      source: "twelve-data",
      captured_at: captured,
    });
    vi.resetModules();
    const first = await import("@/lib/daily-price-history");
    const seeded = first.memoryDailyPriceStore();
    for (let nonce = 1; nonce <= 8; nonce += 1) {
      for (let seq = 1; seq <= 8; seq += 1) {
        const symbol = `#${nonce.toString(36)}${seq.toString(36)}`;
        expect(await first.appendDailyClose(seeded, receiptRow(symbol), DAILY_PRICE_FEEDS)).toBe("inserted");
      }
    }
    const prior = new Set((await seeded.list()).map((row) => row.symbol));
    expect(prior.size).toBe(64);
    vi.resetModules();
    const second = await import("@/lib/daily-price-history");
    const spent = await second.captureDailyCloses({
      now,
      store: seeded,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ"), nzName("FPH.NZ")],
      sessions: 1,
      creditsAlreadyUsed: second.creditsChargedToday(await seeded.list(), now),
      nowMs: () => now.getTime(),
      readBatch: async () => {
        throw new Error("upstream");
      },
    });
    const afterSpend = await seeded.list();
    const fresh = afterSpend.filter((row) => !prior.has(row.symbol));
    expect(spent.credits).toBe(2);
    expect(fresh).toHaveLength(2);
    expect(fresh.every((row) => /^#[0-9A-F]{32}$/.test(row.symbol))).toBe(true);
    expect(new Set(afterSpend.map((row) => row.symbol)).size).toBe(afterSpend.length);
    expect(second.creditsChargedToday(afterSpend, now)).toBe(66);

    const full = second.memoryDailyPriceStore();
    for (let i = 0; i < 500; i += 1) {
      expect(await second.appendDailyClose(full, receiptRow(second.creditReceiptSymbol()), DAILY_PRICE_FEEDS)).toBe("inserted");
    }
    expect(second.creditsChargedToday(await full.list(), now)).toBe(500);
    vi.resetModules();
    const third = await import("@/lib/daily-price-history");
    let calls = 0;
    const capped = await third.captureDailyCloses({
      now,
      store: full,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("AIR.NZ"), nzName("FPH.NZ"), nzName("MEL.NZ")],
      sessions: 1,
      creditsAlreadyUsed: third.creditsChargedToday(await full.list(), now),
      nowMs: () => now.getTime(),
      readBatch: async () => {
        calls += 1;
        throw new Error("upstream");
      },
    });
    expect(calls).toBe(0);
    expect(capped.credits).toBe(0);
    expect(capped.deferred).toBe(3);
    expect(third.creditsChargedToday(await full.list(), now)).toBe(500);
    expect(new Set((await full.list()).map((row) => row.symbol)).size).toBe(500);

    const symbol = creditReceiptSymbol();
    expect(symbol).toMatch(/^#[0-9a-f]{32}$/);
    expect(idemKey("2026-01-15", "NASDAQ", symbol).length).toBeLessThanOrEqual(60);

    const backing = memoryDailyPriceStore();
    let storedReceipts = 0;
    const blocking = {
      async find(date: string, market: string, symbolKey: string) {
        const hit = await backing.find(date, market, symbolKey);
        if (hit) return hit;
        if (isCreditReceipt(symbolKey) && storedReceipts >= 1) return receiptRow(symbolKey);
        return null;
      },
      async insert(row: DailyCloseRow) {
        if (isCreditReceipt(row.symbol)) storedReceipts += 1;
        await backing.insert(row);
      },
      list: () => backing.list(),
    };
    let blockedCalls = 0;
    const stopped = await captureDailyCloses({
      now,
      store: blocking,
      feeds: DAILY_PRICE_FEEDS,
      names: [nzName("A.NZ"), nzName("B.NZ"), nzName("C.NZ"), nzName("D.NZ")],
      sessions: 1,
      budget: { creditsPerMinute: 8, maxCreditsPerRun: 8, batchSize: 2, budgetMs: 60_000, dailyCreditCeiling: 500 },
      nowMs: () => now.getTime(),
      readBatch: async () => {
        blockedCalls += 1;
        throw new TwelveCallError("timeout", null);
      },
    });
    expect(blockedCalls).toBe(1);
    expect(stopped.credits).toBe(2);
    expect(stopped.deferred).toBe(2);
    expect(storedReceipts).toBe(1);

    const air: DailyCloseRow = { date: "2026-01-15", market: "NZX", symbol: "AIR.NZ", close: 0.62, change: null, source: "twelve-data", captured_at: captured };
    const lines = joinClosesAndPredictions([receiptRow("#AABB"), air], []);
    expect(lines.map((line) => line.symbol)).toEqual(["AIR.NZ"]);
    const board = buildSessionBoard({ now, rows: [receiptRow("#AABB"), air], names: [nzName("AIR.NZ")] });
    expect(board.map((row) => row.symbol)).toEqual(["AIR.NZ"]);
    expect(board[0].close).toBe(0.62);
    expect(comparisonCsv(boardToComparison(board, []))).not.toContain("#");
    const state = createHistoryReadState();
    absorbHistoryPage(state, [receiptRow("#AABB"), air], 2, HISTORY_PAGE_SIZE);
    expect(state.kept.map((row) => row.symbol)).toEqual(["AIR.NZ"]);
    const server = read("src/lib/daily-price-history.server.ts");
    expect(server).toContain("if (chosen && !isCreditReceipt(chosen.symbol))");
    expect(server).toContain("isCreditReceipt(row.symbol)");
    expect(read("src/app/markets/daily-prices/page.tsx")).toContain("rows: history.ok ? history.rows : []");
    expect(read("src/app/markets/daily-prices/page.tsx")).toContain("sessionTableText(row)");
    expect(read("src/app/markets/daily-prices/export/route.ts")).toContain("comparisonCsv(boardToComparison(board, predictions))");
    expect(read("src/app/api/cron/daily-prices/route.ts")).toContain("creditsAlreadyUsed: stored.creditsToday");
  }, 20_000);
});

describe("DAILY-PRICES-GAP session close after 17:00", () => {
  const AIR = { market: "NZX" as const, symbol: "AIR.NZ", name: "Air New Zealand", role: "constituent" as const };
  const thursday = {
    date: "2026-11-26",
    market: "NZX" as const,
    symbol: "AIR.NZ",
    close: 0.57,
    change: 0.01,
    source: "fixture",
    captured_at: "2026-11-27T17:07:00.000Z",
  };

  function quote(quotedAt: string, price: number, change: number) {
    return { symbol: "AIR.NZ", price, change, source: TWELVE_DATA_SOURCE, quotedAt };
  }

  function airAt(now: string, ticker: ReturnType<typeof quote>[], rows: DailyCloseRow[] = []) {
    const board = buildSessionBoard({
      now: new Date(now),
      rows,
      names: [AIR],
      ticker,
    });
    return board[0];
  }

  it("at 16:59 NZDT keeps the previous session close from the ticker", () => {
    const row = airAt("2026-11-27T03:59:00.000Z", [quote("2026-11-26T04:00:00.000Z", 0.585, 0.4)]);
    expect(row).toMatchObject({
      date: "2026-11-26",
      sessionDate: "2026-11-26",
      close: 0.585,
      change: 0.4,
      source: TWELVE_DATA_SOURCE,
      closeNote: null,
    });
    expect(sessionTableText(row).close).not.toBe("gap");
    expect(sessionTableText(row).change).not.toBe("gap");
    expect(sessionTableText(row).source).toBe(TWELVE_DATA_SOURCE);
  });

  it("at 17:30 NZDT shows that session's ticker close, not the stored previous day", () => {
    const row = airAt("2026-11-27T04:30:00.000Z", [quote("2026-11-27T04:00:00.000Z", 0.59, -1.2)], [thursday]);
    expect(row).toMatchObject({
      date: "2026-11-27",
      sessionDate: "2026-11-27",
      close: 0.59,
      change: -1.2,
      source: TWELVE_DATA_SOURCE,
      closeNote: null,
    });
    expect(sessionTableText(row)).toMatchObject({
      close: expect.not.stringContaining("gap"),
      change: expect.not.stringContaining("gap"),
      source: TWELVE_DATA_SOURCE,
    });
  });

  it("on Saturday shows Friday's ticker close", () => {
    const row = airAt("2026-11-27T15:00:00.000Z", [quote("2026-11-27T04:00:00.000Z", 0.59, -1.2)], [thursday]);
    expect(row).toMatchObject({
      date: "2026-11-27",
      sessionDate: "2026-11-27",
      close: 0.59,
      change: -1.2,
      source: TWELVE_DATA_SOURCE,
      closeNote: null,
    });
    expect(sessionTableText(row).source).not.toBe("gap");
    expect(sessionTableText(row).close).not.toBe("gap");
  });

  it("on the September DST changeover shows Friday's close in Auckland time", () => {
    const row = airAt("2026-09-27T04:30:00.000Z", [quote("2026-09-25T05:00:00.000Z", 0.61, 0.2)]);
    expect(row).toMatchObject({
      date: "2026-09-25",
      sessionDate: "2026-09-25",
      close: 0.61,
      change: 0.2,
      source: TWELVE_DATA_SOURCE,
      closeNote: null,
    });
    expect(sessionTableText(row).close).not.toBe("gap");
    expect(sessionTableText(row).change).not.toBe("gap");
    expect(sessionTableText(row).source).not.toBe("gap");
  });

  it("on a public holiday shows the previous close with its date when the tape would drop it", () => {
    const now = new Date("2026-04-27T05:30:00.000Z");
    const quotedAt = "2026-04-24T05:00:00.000Z";
    expect(tapeCloseIsPreviousSession({ nzx: [{ quotedAt }] }, now)).toBe(true);
    const row = airAt(now.toISOString(), [quote(quotedAt, 0.55, -0.4)]);
    expect(row).toMatchObject({
      date: "2026-04-24",
      sessionDate: "2026-04-27",
      close: 0.55,
      change: -0.4,
      source: TWELVE_DATA_SOURCE,
    });
    expect(row.closeNote).toBe("24 Apr 2026");
    const text = sessionTableText(row);
    expect(text.close).toContain("24 Apr 2026");
    expect(text.close).not.toContain("gap");
    expect(text.change).not.toBe("gap");
    expect(text.source).toBe(TWELVE_DATA_SOURCE);
  });

  it("the daily prices table reads the ticker quote instead of leaving a gap", () => {
    const page = read("src/app/markets/daily-prices/page.tsx");
    expect(page).toContain("tickerEquityQuotes()");
    expect(page).toContain("sessionTableText");
    expect(page).not.toContain('row.source ?? "gap"');
  });

  it("prints a tape percent with % and a stored price change without one", () => {
    const stored = airAt("2026-11-27T04:30:00.000Z", [], [thursday]);
    const tape = airAt("2026-11-27T04:30:00.000Z", [quote("2026-11-27T04:00:00.000Z", 0.59, -1.2)]);
    expect(stored.change).toBe(0.01);
    expect(sessionTableText(stored).change).not.toContain("%");
    expect(tape.change).toBe(-1.2);
    expect(sessionTableText(tape).change).toContain("%");
  });

  it("at 14:00 NZDT does not present a live quote as the close", () => {
    const live = quote("2026-11-27T01:00:00.000Z", 0.6, 1.5);
    const empty = airAt("2026-11-27T01:00:00.000Z", [live]);
    expect(empty.close).toBeNull();
    expect(empty.change).toBeNull();
    expect(empty.source).toBeNull();
    expect(sessionTableText(empty).close).toBe("gap");
    const prior = airAt("2026-11-27T01:00:00.000Z", [live], [thursday]);
    expect(prior).toMatchObject({ date: "2026-11-26", close: 0.57, change: 0.01, source: "fixture" });
    expect(sessionTableText(prior).change).not.toContain("%");
  });

  it("drops a tape quote with no quote time", () => {
    const undated = { symbol: "AIR.NZ", price: 0.59, change: -1.2, source: PUBLIC_EQUITY_SOURCE, quotedAt: null as unknown as string };
    const row = airAt("2026-11-27T04:30:00.000Z", [undated]);
    expect(row.close).toBeNull();
    expect(sessionTableText(row)).toEqual({ close: "gap", change: "gap", source: "gap" });
    const kept = airAt("2026-11-27T04:30:00.000Z", [undated], [thursday]);
    expect(kept).toMatchObject({ date: "2026-11-26", close: 0.57, source: "fixture" });
  });

  it("matches tape symbols to directory symbols, including a bare AIR and BHP.AX", () => {
    // 18:30 NZDT is 16:30 in Sydney, so both the NZX and ASX sessions have closed.
    // tickerEquityQuotes emits { symbol, quotedAt, price, changePct }. Live keys are the
    // internal tickers fetchLiveQuotes writes (AIR.NZ, BHP.AX), not Twelve's bare stem.
    const quotedAt = "2026-11-27T04:00:00.000Z";
    const asxAt = "2026-11-27T05:00:00.000Z";
    const names = [
      AIR,
      { market: "ASX" as const, symbol: "BHP.AX", name: "BHP Group", role: "constituent" as const },
      { market: "NZX" as const, symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" as const },
      { market: "ASX" as const, symbol: "FPH.AX", name: "Fisher & Paykel Healthcare", role: "constituent" as const },
    ];
    const now = new Date("2026-11-27T05:30:00.000Z");
    const live = sessionTickerFromEquityQuotes([
      { symbol: "AIR.NZ", quotedAt, price: 0.59, changePct: -1.2 },
      { symbol: "BHP.AX", quotedAt: asxAt, price: 42.1, changePct: 0.4 },
      { symbol: "FPH.NZ", quotedAt, price: 36.2, changePct: 0.5 },
      { symbol: "FPH.AX", quotedAt: asxAt, price: 30.1, changePct: -0.3 },
    ], TWELVE_DATA_SOURCE);
    const board = buildSessionBoard({ now, rows: [], names, ticker: live });
    expect(board.find((row) => row.symbol === "AIR.NZ")?.close).toBe(0.59);
    expect(sessionTableText(board.find((row) => row.symbol === "AIR.NZ")!).change).toContain("%");
    expect(board.find((row) => row.symbol === "BHP.AX")?.close).toBe(42.1);
    expect(board.find((row) => row.symbol === "FPH.NZ")?.close).toBe(36.2);
    expect(board.find((row) => row.symbol === "FPH.AX")?.close).toBe(30.1);

    const bare = sessionTickerFromEquityQuotes([
      { symbol: "AIR", quotedAt, price: 0.585, changePct: 0.4 },
      { symbol: "BHP", quotedAt: asxAt, price: 41, changePct: -0.2 },
      { symbol: "FPH", quotedAt, price: 99, changePct: 1 },
    ], TWELVE_DATA_SOURCE);
    const aliased = buildSessionBoard({ now, rows: [], names, ticker: bare });
    expect(aliased.find((row) => row.symbol === "AIR.NZ")?.close).toBe(0.585);
    expect(aliased.find((row) => row.symbol === "BHP.AX")?.close).toBe(41);
    expect(aliased.find((row) => row.symbol === "FPH.NZ")?.close).toBeNull();
    expect(aliased.find((row) => row.symbol === "FPH.AX")?.close).toBeNull();
  });

  it("does not grade a report signal against a tape price", () => {
    const tape = airAt("2026-11-27T04:30:00.000Z", [quote("2026-11-27T04:00:00.000Z", 0.59, -1.2)]);
    const graded = boardToComparison(
      [{ ...tape, captured_at: "2026-11-27T04:00:00.000Z", fromTape: true }],
      [{ date: "2026-11-27", market: "NZX", symbol: "AIR.NZ", label: "Sell", predictedPrice: 0.5, origin: "report", asOf: "2026-11-27T01:00:00.000Z" }]
    );
    const line = graded.find((row) => row.symbol === "AIR.NZ");
    expect(line?.predictedPrice).toBe(0.5);
    expect(line?.close).toBeNull();
    expect(line?.source).toBeNull();
    expect(comparisonCsv(graded)).not.toContain("0.59");
  });

  it("a 14:00 quote on the session day is not that day's close at 18:00", () => {
    const live = quote("2026-11-27T01:00:00.000Z", 0.6, 1.5);
    const empty = airAt("2026-11-27T05:00:00.000Z", [live]);
    expect(empty.close).toBeNull();
    expect(sessionTableText(empty)).toEqual({ close: "gap", change: "gap", source: "gap" });
    const prior = airAt("2026-11-27T05:00:00.000Z", [live], [thursday]);
    expect(prior).toMatchObject({ date: "2026-11-26", close: 0.57, change: 0.01, source: "fixture", fromTape: false });
    expect(sessionTableText(prior).change).not.toContain("%");
  });

  it("a 17:05 quote is that day's tape close at 18:00", () => {
    const row = airAt("2026-11-27T05:00:00.000Z", [quote("2026-11-27T04:05:00.000Z", 0.59, -1.2)]);
    expect(row).toMatchObject({
      date: "2026-11-27",
      sessionDate: "2026-11-27",
      close: 0.59,
      change: -1.2,
      source: TWELVE_DATA_SOURCE,
      fromTape: true,
      closeNote: null,
    });
    expect(sessionTableText(row).change).toContain("%");
  });

  it("ignores a Yahoo quote at 17:05 and uses a Twelve Data quote at 17:05", () => {
    const now = "2026-11-27T05:00:00.000Z";
    const at = "2026-11-27T04:05:00.000Z";
    const yahoo = airAt(now, [{ symbol: "AIR.NZ", price: 0.59, change: -1.2, source: PUBLIC_EQUITY_SOURCE, quotedAt: at }]);
    expect(yahoo.close).toBeNull();
    expect(sessionTableText(yahoo)).toEqual({ close: "gap", change: "gap", source: "gap" });
    const yahooId = airAt(now, [{ symbol: "AIR.NZ", price: 0.59, change: -1.2, source: "yahoo-finance", quotedAt: at }], [thursday]);
    expect(yahooId).toMatchObject({ date: "2026-11-26", close: 0.57, source: "fixture", fromTape: false });
    const unknown = airAt(now, [{ symbol: "AIR.NZ", price: 0.59, change: -1.2, source: "", quotedAt: at }]);
    expect(unknown.close).toBeNull();
    const twelve = airAt(now, [{ symbol: "AIR.NZ", price: 0.59, change: -1.2, source: TWELVE_DATA_SOURCE, quotedAt: at }]);
    expect(twelve).toMatchObject({
      date: "2026-11-27",
      close: 0.59,
      source: TWELVE_DATA_SOURCE,
      fromTape: true,
    });
    expect(sessionTableText(twelve).change).toContain("%");
    const page = read("src/app/markets/daily-prices/page.tsx");
    expect(page).toContain("Yahoo Finance is not used here.");
    expect(page).not.toContain("Yahoo Finance is not stored");
    expect(page).toContain("A gap is a session Twelve Data did not return.");
    expect(page).not.toContain("the table shows the quote the market tape already has");
  });

  it("a 14:00 quote from the previous session is not a prior close", () => {
    const row = airAt("2026-11-27T21:00:00.000Z", [quote("2026-11-26T01:00:00.000Z", 0.58, 0.3)]);
    expect(row.sessionDate).toBe("2026-11-27");
    expect(row.close).toBeNull();
    expect(sessionTableText(row)).toEqual({ close: "gap", change: "gap", source: "gap" });
  });

  it("applies the same official-close clock to an ASX symbol", () => {
    const bhp = { market: "ASX" as const, symbol: "BHP.AX", name: "BHP Group", role: "constituent" as const };
    const thursdayAsx: DailyCloseRow = {
      date: "2026-11-26",
      market: "ASX",
      symbol: "BHP.AX",
      close: 41,
      change: 0.2,
      source: "fixture",
      captured_at: "2026-11-27T19:07:00.000Z",
    };
    const at = (now: string, quotedAt: string, price: number, rows: DailyCloseRow[] = []) =>
      buildSessionBoard({
        now: new Date(now),
        rows,
        names: [bhp],
        ticker: [{ symbol: "BHP.AX", price, change: 0.4, source: TWELVE_DATA_SOURCE, quotedAt }],
      })[0];
    const early = at("2026-11-27T07:00:00.000Z", "2026-11-27T03:00:00.000Z", 42);
    expect(early.close).toBeNull();
    expect(sessionTableText(early).close).toBe("gap");
    const kept = at("2026-11-27T07:00:00.000Z", "2026-11-27T03:00:00.000Z", 42, [thursdayAsx]);
    expect(kept).toMatchObject({ date: "2026-11-26", close: 41, source: "fixture", fromTape: false });
    const closed = at("2026-11-27T07:00:00.000Z", "2026-11-27T05:05:00.000Z", 42.5);
    expect(closed).toMatchObject({
      date: "2026-11-27",
      sessionDate: "2026-11-27",
      close: 42.5,
      source: TWELVE_DATA_SOURCE,
      fromTape: true,
    });
    expect(sessionTableText(closed).change).toContain("%");
    const stale = at("2026-11-27T23:00:00.000Z", "2026-11-26T03:00:00.000Z", 40);
    expect(stale.sessionDate).toBe("2026-11-27");
    expect(stale.close).toBeNull();
  });

  it("reads the same equity cache /api/ticker writes and does not fetch upstream", () => {
    const page = read("src/app/markets/daily-prices/page.tsx");
    const ticker = read("src/lib/public-ticker.ts");
    const start = ticker.indexOf("export async function tickerEquityQuotes");
    const end = ticker.indexOf("export async function lastGoodEquityAt");
    const fn = ticker.slice(start, end);
    expect(page).toContain("tickerEquityQuotes()");
    expect(page).not.toContain("fetchLiveQuotes");
    expect(page).not.toContain("loadPublicTicker");
    expect(page).not.toContain("twelvedata");
    expect(fn).toContain("edgeEquityGet");
    expect(fn).not.toContain("fetch");
    expect(fn).not.toContain("twelvedata");
    expect(ticker).toContain("https://af-internal.invalid/ticker-equity-last-good");
  });

  it("a newer credit receipt does not hide the stored close on the board, page, CSV, or history", () => {
    const stored: DailyCloseRow = {
      date: "2026-01-15",
      market: "NZX",
      symbol: "AIR.NZ",
      close: 0.62,
      change: 0.01,
      source: TWELVE_DATA_SOURCE,
      captured_at: "2026-01-15T05:30:00.000Z",
    };
    const receipt: DailyCloseRow = {
      date: "2026-01-17",
      market: "NZX",
      symbol: "#A1B2C3D4E5F60718293A4B5C6D7E8F90",
      close: 1,
      change: null,
      source: TWELVE_DATA_SOURCE,
      captured_at: "2026-01-16T05:30:00.000Z",
    };
    const history = createHistoryReadState();
    absorbHistoryPage(history, [receipt, stored], 2, HISTORY_PAGE_SIZE);
    expect(history.newest.get("NZX")).toBe("2026-01-15");
    expect(history.kept.map((row) => row.symbol)).toEqual(["AIR.NZ"]);

    const now = new Date("2026-01-16T05:30:00.000Z");
    const airName = { market: "NZX" as const, symbol: "AIR.NZ", name: "Air New Zealand", role: "constituent" as const };
    const fphName = { market: "NZX" as const, symbol: "FPH.NZ", name: "Fisher & Paykel Healthcare", role: "constituent" as const };
    const board = buildSessionBoard({
      now,
      rows: [receipt, stored],
      names: [airName, fphName],
      ticker: [{ symbol: "FPH.NZ", price: 36.8, change: 1.1, source: PUBLIC_EQUITY_SOURCE, quotedAt: "2026-01-16T05:30:00.000Z" }],
    });
    const air = board.find((row) => row.symbol === "AIR.NZ")!;
    expect(air).toMatchObject({
      date: "2026-01-15",
      sessionDate: "2026-01-16",
      close: 0.62,
      change: 0.01,
      source: TWELVE_DATA_SOURCE,
      closeNote: "15 Jan 2026",
      fromTape: false,
    });
    expect(sessionTableText(air)).toEqual({
      close: "0.62 (15 Jan 2026)",
      change: "0.01",
      source: TWELVE_DATA_SOURCE,
    });
    const empty = board.find((row) => row.symbol === "FPH.NZ")!;
    expect(sessionTableText(empty)).toEqual({ close: "gap", change: "gap", source: "gap" });
    expect(empty.source).toBeNull();

    const csv = comparisonCsv(boardToComparison(board, []));
    expect(csv).toContain("AIR.NZ");
    expect(csv).toContain("0.62");
    expect(csv).not.toContain("#");
    expect(csv).not.toContain(PUBLIC_EQUITY_SOURCE);
    expect(joinClosesAndPredictions([receipt, stored], []).map((line) => line.symbol)).toEqual(["AIR.NZ"]);

    const page = read("src/app/markets/daily-prices/page.tsx");
    expect(page).toContain("sessionTableText(row)");
    expect(page).toContain("buildSessionBoard");
    expect(page).toContain("Yahoo Finance is not used here.");
    expect(read("src/app/markets/daily-prices/export/route.ts")).toContain("comparisonCsv(boardToComparison(board, predictions))");
    const server = read("src/lib/daily-price-history.server.ts");
    expect(server).toContain("if (chosen && !isCreditReceipt(chosen.symbol))");
    expect(server).toContain("if (isCreditReceipt(row.symbol) || !dates.has(row.date))");
  });
});

