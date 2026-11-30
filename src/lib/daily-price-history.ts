/**
 * Append-only daily closes, backfill, and the comparison with report signals.
 * No network. A missing bar stays missing. A directory seed is not a close.
 */

import { signalRowFromPick, type StoredSignalReport } from "@/lib/chat-signals";
import { emptyTwelveErrors, isTwelveRateLimitError, isTwelveTimeout, twelveErrorsOnBatch, TWELVE_DATA_SOURCE, TwelveCallError, type TwelveErrorCounts } from "@/lib/daily-price-twelve";
import { resolveExchange } from "@/lib/market-intel";
import { captureBatchKey, captureBudgetFromEnv, captureWorkOrder, creditWaitMs, waitForCredits, type CaptureBudget } from "@/lib/daily-price-capture";
import { dailyPriceDirectory, type DirectoryName } from "@/lib/daily-price-directory";
import {
  completedSessionDates,
  isAucklandCaptureWindow,
  lastCompletedSessionDate,
  aucklandWall,
} from "@/lib/daily-price-schedule";
import {
  DATA_LICENCE_REVIEW,
  historyStoreAllowed,
  type DailyMarket,
  type DailyPriceFeed,
} from "@/lib/daily-price-sources";

export const HISTORY_UNAVAILABLE = "history unavailable";
export const BACKFILL_SESSIONS = 20;

export interface DailyCloseRow {
  date: string;
  market: DailyMarket;
  symbol: string;
  close: number;
  change: number | null;
  source: string;
  captured_at: string;
}

export interface DailyPriceStore {
  find(date: string, market: string, symbol: string): Promise<DailyCloseRow | null>;
  insert(row: DailyCloseRow): Promise<void>;
  list(): Promise<DailyCloseRow[]>;
}

export type AppendResult = "inserted" | "exists" | "rejected";

const MARKETS = new Set<DailyMarket>(["NZX", "ASX", "DOW", "NASDAQ"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A spent Twelve Data credit. Not a price. Every close-table reader skips a symbol that starts with `#`. */
export function isCreditReceipt(symbol: string): boolean {
  return symbol.trim().startsWith("#");
}

/**
 * One receipt id per call, unique across isolates. `#` plus 32 hex chars.
 * idem_key stays under 60 characters (`date|market|symbol`), inside a short string field.
 */
export function creditReceiptSymbol(): string {
  return `#${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * One `#` receipt is one Twelve Data symbol call on this Auckland day.
 * Close rows are not credits: one call can store many session dates.
 */
export function countsAsCreditToday(row: { symbol: string; source: string; captured_at: string }, now: Date): boolean {
  if (!isCreditReceipt(row.symbol) || row.source !== TWELVE_DATA_SOURCE) return false;
  const ms = Date.parse(row.captured_at);
  if (!Number.isFinite(ms)) return false;
  return aucklandWall(new Date(ms)).iso === aucklandWall(now).iso;
}

export function creditsChargedToday(rows: readonly { symbol: string; source: string; captured_at: string }[], now: Date): number {
  return rows.reduce((total, row) => total + (countsAsCreditToday(row, now) ? 1 : 0), 0);
}

export function idemKey(date: string, market: string, symbol: string): string {
  return `${date}|${market}|${symbol.toUpperCase()}`;
}

export function memoryDailyPriceStore(seed: DailyCloseRow[] = []): DailyPriceStore {
  const rows = [...seed];
  return {
    async find(date, market, symbol) {
      const key = idemKey(date, market, symbol);
      const hits = rows.filter((row) => idemKey(row.date, row.market, row.symbol) === key);
      return canonicalRow(hits);
    },
    async insert(row) {
      rows.push({ ...row, symbol: row.symbol.toUpperCase() });
    },
    async list() {
      return rows.map((row) => ({ ...row }));
    },
  };
}

/** Earliest capture wins. Later rows for the same key are ignored and not deleted. */
export function canonicalRow(rows: readonly DailyCloseRow[]): DailyCloseRow | null {
  let best: DailyCloseRow | null = null;
  for (const row of rows) {
    if (!best || row.captured_at < best.captured_at) best = row;
  }
  return best ? { ...best } : null;
}

function finiteChange(value: number | null | undefined): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

export async function appendDailyClose(
  store: DailyPriceStore,
  row: DailyCloseRow,
  feeds?: readonly DailyPriceFeed[]
): Promise<AppendResult> {
  if (!DATE_RE.test(row.date) || !MARKETS.has(row.market)) return "rejected";
  const symbol = row.symbol.trim().toUpperCase();
  if (!symbol) return "rejected";
  if (typeof row.close !== "number" || !Number.isFinite(row.close) || !(row.close > 0)) return "rejected";
  if (row.change != null && (typeof row.change !== "number" || !Number.isFinite(row.change))) return "rejected";
  if (!row.source.trim() || !historyStoreAllowed(row.source, feeds)) return "rejected";
  if (!row.captured_at || Number.isNaN(Date.parse(row.captured_at))) return "rejected";
  if (await store.find(row.date, row.market, symbol)) return "exists";
  // A second look closes the gap where another run inserted after the first look.
  if (await store.find(row.date, row.market, symbol)) return "exists";
  await store.insert({
    date: row.date,
    market: row.market,
    symbol,
    close: row.close,
    change: finiteChange(row.change),
    source: row.source.trim().toLowerCase(),
    captured_at: row.captured_at,
  });
  return "inserted";
}

export interface FeedBar {
  date: string;
  close: number | null;
  /** Present only when the feed sent a session change. */
  change?: number | null;
}

/**
 * Exact session dates only. A missing or non-positive close is left out.
 * An earlier bar is not copied forward.
 */
export function exactBars(bars: readonly FeedBar[], dates: readonly string[]): FeedBar[] {
  const want = new Set(dates);
  const seen = new Set<string>();
  const out: FeedBar[] = [];
  for (const bar of bars) {
    if (!want.has(bar.date) || seen.has(bar.date)) continue;
    if (typeof bar.close !== "number" || !Number.isFinite(bar.close) || !(bar.close > 0)) continue;
    if (bar.change != null && (typeof bar.change !== "number" || !Number.isFinite(bar.change))) continue;
    seen.add(bar.date);
    out.push({ date: bar.date, close: bar.close, change: finiteChange(bar.change) });
  }
  return out;
}

export interface FeedPrint {
  date: string;
  market: DailyMarket;
  symbol: string;
  close: number;
  change: number | null;
  source: string;
}

export function printsFromBars(input: {
  market: DailyMarket;
  symbol: string;
  source: string;
  bars: readonly FeedBar[];
  dates: readonly string[];
}): FeedPrint[] {
  return exactBars(input.bars, input.dates).map((bar) => ({
    date: bar.date,
    market: input.market,
    symbol: input.symbol.toUpperCase(),
    close: bar.close as number,
    change: bar.change ?? null,
    source: input.source,
  }));
}

export interface CaptureSkip {
  source: string;
  reason: typeof DATA_LICENCE_REVIEW | "missing-feed";
}

export interface CaptureReport {
  ran: boolean;
  reason: string;
  /** True only when this run finished the queue with nothing left and no Twelve Data error. */
  complete: boolean;
  inserted: number;
  existing: number;
  gaps: number;
  skipped: CaptureSkip[];
  /** Symbols left for a later run because the credit cap or the time budget was hit. */
  deferred: number;
  /** Twelve Data credits this run spent, including calls that stored nothing. */
  credits: number;
  twelveErrors: TwelveErrorCounts;
}

/** One line for the route log and the cron.yml step. Counts only: no URL, no key. */
export function dailyPricesLogLine(report: Pick<CaptureReport, "ran" | "inserted" | "gaps" | "deferred" | "credits" | "complete" | "twelveErrors">): string {
  const errors = report.twelveErrors;
  const status = errors.status == null ? "" : String(errors.status);
  return `[daily-prices] ran=${report.ran} inserted=${report.inserted} gaps=${report.gaps} deferred=${report.deferred} credits=${report.credits} complete=${report.complete} twelveErrors=http:${errors.http},null:${errors.null},timeout:${errors.timeout},missing:${errors.missing} status=${status}`;
}

function addTwelveErrors(into: TwelveErrorCounts, extra: TwelveErrorCounts) {
  into.http += extra.http;
  into.null += extra.null;
  into.timeout += extra.timeout;
  into.missing += extra.missing;
  if (into.status == null && extra.status != null) into.status = extra.status;
}

/**
 * Don't start a Twelve Data call unless a full upstream timeout (8s) plus slack
 * still ends inside budgetMs. The reserve is 15s, so a 60s budget stops at 45s.
 */
export const CAPTURE_CALL_RESERVE_MS = 15_000;

function captureBudgetSpent(started: number, at: number, budgetMs: number): boolean {
  const reserve = Math.min(CAPTURE_CALL_RESERVE_MS, Math.floor(budgetMs / 2));
  return at + reserve >= started + budgetMs;
}

export const HISTORY_PAGE_SIZE = 1000;
const DISPLAY_MARKETS: DailyMarket[] = ["NZX", "ASX", "DOW", "NASDAQ"];

export interface HistoryReadState {
  newest: Map<string, string>;
  done: Set<string>;
  kept: DailyCloseRow[];
}

export function createHistoryReadState(): HistoryReadState {
  return { newest: new Map(), done: new Set(), kept: [] };
}

/**
 * Pages arrive newest date first. Keep every row of each market's newest date,
 * including when that date is split across pages. Stop once every market has
 * moved on to an older date, or the page is short.
 */
export function absorbHistoryPage(
  state: HistoryReadState,
  rows: readonly DailyCloseRow[],
  rawLength: number,
  pageSize: number
): { continue: boolean } {
  for (const row of rows) {
    if (!DISPLAY_MARKETS.includes(row.market) || isCreditReceipt(row.symbol)) continue;
    const known = state.newest.get(row.market);
    if (!known) {
      state.newest.set(row.market, row.date);
      state.kept.push(row);
    } else if (row.date === known) {
      state.kept.push(row);
    } else if (row.date < known) {
      state.done.add(row.market);
    }
  }
  const short = rawLength < pageSize;
  const allDone = DISPLAY_MARKETS.every((market) => state.done.has(market));
  return { continue: !short && !allDone };
}

export async function captureDailyCloses(args: {
  now: Date;
  force?: boolean;
  store: DailyPriceStore;
  feeds: readonly DailyPriceFeed[];
  names?: readonly DirectoryName[];
  sessions?: number;
  storedKeys?: ReadonlySet<string>;
  /** Credits already spent today, from creditsChargedToday. Failures count. */
  creditsAlreadyUsed?: number;
  /** Credit times from symbols stored in the last minute, so the next run keeps the 8/minute pace. */
  priorStamps?: readonly number[];
  budget?: CaptureBudget;
  env?: Record<string, string | undefined>;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readFeed?: (feed: DailyPriceFeed, market: DailyMarket, symbol: string, dates: readonly string[]) => Promise<readonly FeedBar[] | null>;
  readBatch?: (
    feed: DailyPriceFeed,
    names: readonly DirectoryName[],
    dates: readonly string[]
  ) => Promise<Map<string, readonly FeedBar[] | null>>;
}): Promise<CaptureReport> {
  const outside: CaptureReport = {
    ran: false,
    reason: "outside-auckland-window",
    complete: false,
    inserted: 0,
    existing: 0,
    gaps: 0,
    skipped: [],
    deferred: 0,
    credits: 0,
    twelveErrors: emptyTwelveErrors(),
  };
  // force does not widen the window. 00:30 and 05:59 Auckland store nothing.
  if (!isAucklandCaptureWindow(args.now)) return outside;
  const budget = args.budget ?? captureBudgetFromEnv(args.env);
  const nowMs = args.nowMs ?? (() => Date.now());
  const sleep = args.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const names = args.names ?? dailyPriceDirectory();
  const sessions = args.sessions ?? 1;
  const stored = new Set(args.storedKeys ?? []);
  const started = nowMs();
  const stamps: number[] = [...(args.priorStamps ?? [])];
  const already = args.creditsAlreadyUsed ?? 0;
  let inserted = 0;
  let existing = 0;
  let gaps = 0;
  let credits = 0;
  let deferred = 0;
  let rateLimited = false;
  const twelveErrors = emptyTwelveErrors();
  const skipped: CaptureSkip[] = [];
  const datesByMarket = new Map<DailyMarket, string[]>();
  for (const feed of args.feeds) {
    if (!historyStoreAllowed(feed.id, args.feeds)) {
      skipped.push({ source: feed.id, reason: DATA_LICENCE_REVIEW });
      continue;
    }
    const pending = captureWorkOrder(names.filter((name) => (feed.markets as readonly string[]).includes(name.market))).filter((name) => {
      const dates = datesByMarket.get(name.market) ?? completedSessionDates(name.market, args.now, sessions);
      datesByMarket.set(name.market, dates);
      return dates.some((date) => !stored.has(idemKey(date, name.market, name.symbol)));
    });
    const queue = [...pending];
    let stop = false;
    let receiptBlocked = false;
    const noteReceipt = async (name: DirectoryName, sessionDate: string) => {
      if (feed.id !== TWELVE_DATA_SOURCE) return;
      try {
        const result = await appendDailyClose(
          args.store,
          {
            date: sessionDate || aucklandWall(args.now).iso,
            market: name.market,
            symbol: creditReceiptSymbol(),
            close: 1,
            change: null,
            source: feed.id,
            captured_at: new Date(nowMs()).toISOString(),
          },
          args.feeds
        );
        if (result !== "inserted") receiptBlocked = true;
      } catch {
        receiptBlocked = true;
      }
    };
    while (queue.length) {
      if (captureBudgetSpent(started, nowMs(), budget.budgetMs)) {
        deferred += queue.length;
        stop = true;
        break;
      }
      const room = Math.min(budget.maxCreditsPerRun - credits, budget.dailyCreditCeiling - already - credits);
      if (room <= 0) {
        deferred += queue.length;
        stop = true;
        break;
      }
      const at = nowMs();
      const minuteUsed = stamps.filter((stamp) => at - stamp < 60_000).length;
      const minuteRoom = budget.creditsPerMinute - minuteUsed;
      if (minuteRoom <= 0) {
        const wait = creditWaitMs(stamps, at, 1, budget.creditsPerMinute);
        if (at + wait - started > budget.budgetMs) {
          deferred += queue.length;
          stop = true;
          break;
        }
        await sleep(wait);
        continue;
      }
      const take = Math.min(queue.length, room, minuteRoom, budget.batchSize);
      const seed = queue[0];
      const work: DirectoryName[] = [];
      while (work.length < take && queue.length) {
        const mapped = captureBatchKey(queue[0]);
        if (work.length && mapped !== captureBatchKey(work[0])) break;
        work.push(queue.shift()!);
      }
      if (!work.length) work.push(queue.shift()!);
      await waitForCredits({ cost: work.length, perMinute: budget.creditsPerMinute, stamps, now: nowMs, sleep });
      if (captureBudgetSpent(started, nowMs(), budget.budgetMs)) {
        deferred += work.length + queue.length;
        stop = true;
        break;
      }
      // Count the credit before the outcome. A null, an HTTP error, or a timeout still spent it.
      credits += work.length;
      const dates = datesByMarket.get(seed.market) ?? [];
      let barsBySymbol: Map<string, readonly FeedBar[] | null>;
      let thrown = false;
      try {
        if (args.readBatch) barsBySymbol = await args.readBatch(feed, work, dates);
        else {
          barsBySymbol = new Map();
          for (const name of work) {
            const bars = args.readFeed ? await args.readFeed(feed, name.market, name.symbol, dates) : null;
            barsBySymbol.set(name.symbol.toUpperCase(), bars);
          }
        }
      } catch (err) {
        if (isTwelveRateLimitError(err)) {
          const sessionDate = dates[0] ?? aucklandWall(args.now).iso;
          for (const name of work) await noteReceipt(name, sessionDate);
          deferred += work.length + queue.length;
          rateLimited = true;
          stop = true;
          break;
        }
        thrown = true;
        const kind = err instanceof TwelveCallError ? err.kind : isTwelveTimeout(err) ? "timeout" : "missing";
        const noted = emptyTwelveErrors();
        noted[kind] = work.length;
        if (err instanceof TwelveCallError && err.status != null) noted.status = err.status;
        addTwelveErrors(twelveErrors, noted);
        barsBySymbol = new Map(work.map((name) => [name.symbol.toUpperCase(), null]));
      }
      const attached = thrown ? null : twelveErrorsOnBatch(barsBySymbol);
      if (attached) addTwelveErrors(twelveErrors, attached);
      for (const name of work) {
        const bars = barsBySymbol.get(name.symbol.toUpperCase()) ?? null;
        const sessionDate = dates[0] ?? aucklandWall(args.now).iso;
        // A returned payload spent the credit even when a close was stored. A plain null did not call Twelve Data.
        const called = thrown || !!attached || bars != null;
        if (bars == null) {
          gaps += dates.length;
          if (!called) twelveErrors.missing += 1;
          skipped.push({ source: feed.id, reason: "missing-feed" });
        } else {
          const prints = printsFromBars({ market: name.market, symbol: name.symbol, source: feed.id, bars, dates });
          const found = new Set(prints.map((print) => print.date));
          gaps += dates.filter((date) => !found.has(date) && !stored.has(idemKey(date, name.market, name.symbol))).length;
          for (const print of prints) {
            if (stored.has(idemKey(print.date, print.market, print.symbol))) {
              existing += 1;
              continue;
            }
            const result = await appendDailyClose(
              args.store,
              { ...print, captured_at: new Date(nowMs()).toISOString() },
              args.feeds
            );
            if (result === "inserted") {
              inserted += 1;
              stored.add(idemKey(print.date, print.market, print.symbol));
            } else if (result === "exists") existing += 1;
          }
        }
        if (called) await noteReceipt(name, sessionDate);
      }
      // A receipt that did not insert is an unrecorded spend. Do not call Twelve Data again.
      if (receiptBlocked) {
        deferred += queue.length;
        stop = true;
        break;
      }
    }
    if (stop) break;
  }
  const errorTotal = twelveErrors.http + twelveErrors.null + twelveErrors.timeout + twelveErrors.missing;
  const complete = !rateLimited && deferred === 0 && gaps === 0 && errorTotal === 0;
  const reason = rateLimited ? "rate-limited" : deferred ? "resume" : complete ? "complete" : "captured";
  return { ran: true, reason, complete, inserted, existing, gaps, skipped, deferred, credits, twelveErrors };
}

export interface SessionBoardRow {
  market: DailyMarket;
  symbol: string;
  name: string;
  role: "index" | "constituent";
  date: string;
  close: number | null;
  change: number | null;
  source: string | null;
  captured_at: string | null;
}

export function buildSessionBoard(input: {
  now: Date;
  rows: readonly DailyCloseRow[];
  names?: readonly DirectoryName[];
}): SessionBoardRow[] {
  const names = input.names ?? dailyPriceDirectory();
  const byKey = new Map<string, DailyCloseRow[]>();
  const latestByMarket = new Map<string, string>();
  for (const row of input.rows) {
    if (isCreditReceipt(row.symbol)) continue;
    const key = `${row.market}|${row.symbol.toUpperCase()}`;
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
    const session = latestByMarket.get(row.market);
    if (!session || row.date > session) latestByMarket.set(row.market, row.date);
  }
  return names.map((name) => {
    const stored = byKey.get(`${name.market}|${name.symbol.toUpperCase()}`) ?? [];
    const date = latestByMarket.get(name.market) ?? lastCompletedSessionDate(name.market, input.now);
    const chosen = canonicalRow(stored.filter((row) => row.date === date));
    return {
      market: name.market,
      symbol: name.symbol,
      name: name.name,
      role: name.role,
      date,
      close: chosen?.close ?? null,
      change: chosen?.change ?? null,
      source: chosen?.source ?? null,
      captured_at: chosen?.captured_at ?? null,
    };
  });
}

export interface PredictionRef {
  date: string;
  market: DailyMarket | null;
  symbol: string;
  label: string;
  predictedPrice: number;
  origin: "report";
  asOf: string;
}

export function predictionsFromReports(records: readonly StoredSignalReport[]): PredictionRef[] {
  const out: PredictionRef[] = [];
  for (const record of records) {
    const asOf = String(record.generatedAt || "").trim();
    if (!asOf || Number.isNaN(Date.parse(asOf))) continue;
    const date = aucklandWall(new Date(asOf)).iso;
    const payload = parseReportPayload(record.payload);
    const tickers = Array.isArray(payload?.tickers) ? payload.tickers : [];
    for (const pick of tickers) {
      const signal = signalRowFromPick(pick, asOf, record.bot);
      if (!signal || !(signal.predictedPrice > 0)) continue;
      const market = marketForSignal(signal.ticker, signal.exchange);
      out.push({
        date,
        market,
        symbol: signal.ticker.toUpperCase(),
        label: signal.label,
        predictedPrice: signal.predictedPrice,
        origin: "report",
        asOf,
      });
    }
  }
  return out;
}

function marketForSignal(ticker: string, exchange: string): DailyMarket | null {
  if (exchange === "NZX") return "NZX";
  if (exchange === "ASX") return "ASX";
  if (exchange === "CRYPTO") return null;
  const resolved = resolveExchange(ticker, "US");
  return resolved;
}

function parseReportPayload(payload: unknown): { tickers?: Parameters<typeof signalRowFromPick>[0][] } | null {
  if (payload && typeof payload === "object") return payload as { tickers?: Parameters<typeof signalRowFromPick>[0][] };
  if (typeof payload !== "string" || !payload.trim()) return null;
  try {
    const parsed = JSON.parse(payload) as { tickers?: Parameters<typeof signalRowFromPick>[0][] };
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export interface ComparisonLine {
  date: string;
  market: string | null;
  symbol: string;
  close: number | null;
  change: number | null;
  source: string | null;
  captured_at: string | null;
  label: string | null;
  predictedPrice: number | null;
  predictionOrigin: "report" | null;
}

export function joinClosesAndPredictions(
  closes: readonly DailyCloseRow[],
  predictions: readonly PredictionRef[]
): ComparisonLine[] {
  type Acc = { close: DailyCloseRow | null; prediction: PredictionRef | null };
  const map = new Map<string, Acc>();
  const keyOf = (date: string, symbol: string) => `${date}|${symbol.toUpperCase()}`;
  for (const row of closes) {
    if (isCreditReceipt(row.symbol)) continue;
    const key = keyOf(row.date, row.symbol);
    const acc = map.get(key) ?? { close: null, prediction: null };
    const current = acc.close;
    if (!current || row.captured_at < current.captured_at) acc.close = row;
    map.set(key, acc);
  }
  for (const prediction of predictions) {
    const key = keyOf(prediction.date, prediction.symbol);
    const acc = map.get(key) ?? { close: null, prediction: null };
    if (!acc.prediction || prediction.asOf > acc.prediction.asOf) acc.prediction = prediction;
    map.set(key, acc);
  }
  const lines: ComparisonLine[] = [];
  for (const [key, acc] of map) {
    const [date, symbol] = key.split("|");
    lines.push({
      date,
      market: acc.close?.market ?? acc.prediction?.market ?? null,
      symbol,
      close: acc.close?.close ?? null,
      change: acc.close?.change ?? null,
      source: acc.close?.source ?? null,
      captured_at: acc.close?.captured_at ?? null,
      label: acc.prediction?.label ?? null,
      predictedPrice: acc.prediction?.predictedPrice ?? null,
      predictionOrigin: acc.prediction?.origin ?? null,
    });
  }
  lines.sort((a, b) => (a.date === b.date ? a.symbol.localeCompare(b.symbol) : b.date.localeCompare(a.date)));
  return lines;
}

function csvCell(value: string): string {
  let text = value;
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function comparisonCsv(lines: readonly ComparisonLine[]): string {
  const header = ["date", "market", "symbol", "close", "change", "source", "captured_at", "label", "predicted_price", "prediction_origin"];
  const body = lines.map((line) =>
    [
      line.date,
      line.market ?? "",
      line.symbol,
      line.close == null ? "" : String(line.close),
      line.change == null ? "" : String(line.change),
      line.source ?? "",
      line.captured_at ?? "",
      line.label ?? "",
      line.predictedPrice == null ? "" : String(line.predictedPrice),
      line.predictionOrigin ?? "",
    ]
      .map(csvCell)
      .join(",")
  );
  return [header.join(","), ...body].join("\n");
}

export function boardToComparison(board: readonly SessionBoardRow[], predictions: readonly PredictionRef[]): ComparisonLine[] {
  const closes: DailyCloseRow[] = [];
  for (const row of board) {
    if (row.close == null || !row.source || !row.captured_at) continue;
    closes.push({
      date: row.date,
      market: row.market,
      symbol: row.symbol,
      close: row.close,
      change: row.change,
      source: row.source,
      captured_at: row.captured_at,
    });
  }
  const joined = joinClosesAndPredictions(closes, predictions);
  const seen = new Set(joined.map((line) => `${line.date}|${line.symbol}`));
  for (const row of board) {
    const key = `${row.date}|${row.symbol}`;
    if (seen.has(key)) continue;
    joined.push({
      date: row.date,
      market: row.market,
      symbol: row.symbol,
      close: null,
      change: null,
      source: null,
      captured_at: null,
      label: null,
      predictedPrice: null,
      predictionOrigin: null,
    });
  }
  joined.sort((a, b) => (a.date === b.date ? a.symbol.localeCompare(b.symbol) : b.date.localeCompare(a.date)));
  return joined;
}
