/**
 * TAX-PROOF-1: G01–G13 from fixtures/nz-tax-golden-cases.json, to the cent (roundMoney, half-up).
 * Calls the existing NZ tax functions only. Indicative figures, not tax advice.
 * src/lib/nz-tax-golden.test.ts is the earlier b90 lock of the same ids; this file is the fixture proof.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fifoLotCostNzd, roundFxRate, roundMoney } from "@/lib/currency";
import { buildDividendRecord, withDividendNotes } from "@/lib/dividend-ledger";
import { buildFifPaper, fdrIncome, fifTotals, type FifPaper } from "@/lib/fif-working-paper";
import { buildIr3Helper } from "@/lib/ir3/ir3-helper";
import { foreignTaxCredit, individualFifIncome } from "@/lib/ir3/ir461";
import { fdrForHolding, fifPortfolioIncome, quickSaleAdjustment, rwtOnCashDividend } from "@/lib/nz-tax-calc";
import { taxableIncome, type TaxLedgerRow } from "@/lib/taxable-income";

const YEAR = 2026;

type Golden = {
  id: string;
  title: string;
  inputs: Record<string, string | number>;
  working: string;
  expected: Record<string, string | boolean>;
};

const fixture = JSON.parse(
  readFileSync(path.join(process.cwd(), "src/lib/must-fix/fixtures/nz-tax-golden-cases.json"), "utf8")
) as Golden[];
const byId = Object.fromEntries(fixture.map((c) => [c.id, c])) as Record<string, Golden>;

function num(value: string | number): number {
  return Number(String(value).replace(/,/g, ""));
}

/** First money token, so "55000.00 (over threshold)" and "10,200.00" both parse. */
function moneyIn(value: string | number): number {
  const match = String(value).match(/-?\d[\d,]*(?:\.\d+)?/);
  if (!match) throw new Error(`no amount in ${value}`);
  return num(match[0]);
}

function money(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "n/a";
  return roundMoney(value).toFixed(2);
}

/** Fixture keys that record a research note, not a figure the return path must emit. */
const RESEARCH_NOTE = new Set(["code_today_would_show"]);

function prove(id: string, actual: Record<string, string | boolean>) {
  const row = byId[id];
  const lines = Object.entries(row.expected).map(([key, exp]) => {
    if (RESEARCH_NOTE.has(key)) return `${key} research-note=${exp} (not a product assertion)`;
    const got = actual[key];
    return `${key} actual=${got === undefined ? "n/a" : got} expected=${exp}`;
  });
  console.log(`${id} ${row.title}: ${lines.join("; ")}`);
  for (const [key, exp] of Object.entries(row.expected)) {
    if (RESEARCH_NOTE.has(key)) continue;
    expect(actual[key], `${id} ${key}: actual ${actual[key]} expected ${exp}`).toEqual(exp);
  }
}

function trade(type: "buy" | "sell", ticker: string, day: string, nzd: number, currency = "NZD"): TaxLedgerRow {
  return {
    type,
    asset_type: "stock",
    ticker,
    executed_at: day,
    quantity: 1,
    price: nzd,
    currency,
    fx_rate: 1,
  } as TaxLedgerRow;
}

function usdBuy(ticker: string, day: string, usd: number, fx: number): TaxLedgerRow {
  return {
    type: "buy",
    asset_type: "stock",
    ticker,
    executed_at: day,
    quantity: 1,
    price: usd,
    currency: "USD",
    fx_rate: fx,
  } as TaxLedgerRow;
}

function dividend(ticker: string, day: string, grossNzd: number, withholdingNzd = 0): TaxLedgerRow {
  const built = buildDividendRecord({
    grossNative: grossNzd,
    imputationNzd: 0,
    withholdingNative: withholdingNzd,
    drpNative: 0,
    currency: "NZD",
    fx: 1,
  });
  if (!built.ok) throw new Error(built.message);
  return {
    type: "dividend",
    ticker,
    asset_type: "stock",
    executed_at: day,
    currency: "NZD",
    notes: withDividendNotes("", built.parts),
    cash_nzd: built.parts.netCashNzd,
  } as TaxLedgerRow;
}

function paperOf(rows: TaxLedgerRow[], markets: { ticker: string; openingNzd: number | null; closingNzd: number | null }[] = []) {
  return buildFifPaper({ rows, markets, endingYear: YEAR });
}

/** Exempt books omit the FIF line. The golden cases call that nil income. */
function deMinimis(peak: number) {
  const rows = [trade("buy", "AAPL", "2025-06-01", peak)];
  const paper = paperOf(rows);
  const ir3 = buildIr3Helper({ income: taxableIncome(rows, YEAR), fif: paper });
  const exempt = paper.threshold === "under" || paper.threshold === "at-limit";
  return {
    fif_applies: paper.threshold === "over",
    fif_income: exempt && ir3.fifExempt && !ir3.lines.some((l) => l.incomeType === "FIF income") ? "0.00" : "n/a",
  };
}

function openClose(text: string): { open: number; close: number } {
  const amounts = [...String(text).matchAll(/-?\d[\d,]*(?:\.\d+)?/g)].map((m) => num(m[0]));
  if (amounts.length < 2) throw new Error(`open/close missing in ${text}`);
  return { open: amounts[0], close: amounts[1] };
}

/** "100k->102k" from the Bill Murphy fixture line. */
function kPair(text: string): { open: number; close: number } {
  const match = String(text).match(/(\d+)k->(\d+)k/);
  if (!match) throw new Error(`k-pair missing in ${text}`);
  return { open: Number(match[1]) * 1000, close: Number(match[2]) * 1000 };
}

function portfolioChoice(holdings: { ticker: string; open: number; close: number; dividend?: number; bought?: number }[]) {
  const rows: TaxLedgerRow[] = [];
  const markets = holdings.map((h) => {
    rows.push(trade("buy", h.ticker, "2024-06-01", h.open, "USD"));
    if (h.bought) rows.push(trade("buy", h.ticker, "2025-08-01", h.bought, "USD"));
    if (h.dividend) rows.push(dividend(h.ticker, "2025-09-01", h.dividend));
    return { ticker: h.ticker, openingNzd: h.open, closingNzd: h.close };
  });
  const paper = paperOf(rows, markets);
  const totals = fifTotals(paper.attributing);
  const choice = individualFifIncome(totals.fdrNzd, totals.cvNzd);
  return { paper, totals, choice };
}

describe("TAX-PROOF-1 NZ tax golden cases", () => {
  it("loads G01-G13 from the fixture in order", () => {
    expect(fixture.map((c) => c.id)).toEqual(["G01", "G02", "G03", "G04", "G05", "G06", "G07", "G08", "G09", "G10", "G11", "G12", "G13"]);
  });

  it("G01 under de minimis", () => {
    // No function elects into FIF while cost is NZ$50,000 or under. This is the default exemption.
    prove("G01", deMinimis(moneyIn(byId.G01.inputs.peak_cost_nzd)));
  });

  it("G02 exactly NZ$50,000.00 is exempt (cost must be more than 50,000)", () => {
    prove("G02", deMinimis(moneyIn(byId.G02.inputs.peak_cost_nzd)));
  });

  it.todo("No opt-in to the FIF rules when attributing cost is NZ$50,000 or under (G01 and G02 are the default exemption)");

  it("G03 peak during the year still applies when the 31 March cost is back under", () => {
    const lot1 = moneyIn(byId.G03.inputs.lot1_cost);
    const lot2 = moneyIn(byId.G03.inputs.lot2_cost_bought_10Jun_sold_20Jun);
    // Separate interests: FIFO on one ticker would sell the older lot and would not leave cost_31Mar.
    const paper = paperOf([
      trade("buy", "LOT1", "2025-05-01", lot1),
      trade("buy", "LOT2", "2025-06-10", lot2),
      trade("sell", "LOT2", "2025-06-20", lot2),
    ]);
    const yearEnd = roundMoney(paper.attributing.reduce((sum, row) => sum + (row.costNzd ?? 0), 0));
    expect(money(yearEnd), "31 March cost").toBe(money(moneyIn(byId.G03.inputs.cost_31Mar)));
    prove("G03", { fif_applies: paper.threshold === "over", peak_cost: money(paper.peakCostNzd) });
  });

  it("G04 FDR basic", () => {
    const opening = moneyIn(byId.G04.inputs.opening_mv);
    prove("G04", { fdr: money(fdrForHolding({ openingNzd: opening })) });
    expect(fdrIncome(opening)).toBe(fdrForHolding({ openingNzd: opening }));
  });

  it("G05 FDR with quick sale adjustment", () => {
    const openingShares = Number(byId.G05.inputs.opening_shares);
    const buy = String(byId.G05.inputs.buy).match(/(\d+)\s*sh.*?(-?\d[\d,]*\.\d+)/);
    const sell = String(byId.G05.inputs.sell).match(/(\d+)\s*sh.*?(-?\d[\d,]*\.\d+)/);
    if (!buy || !sell) throw new Error("G05 buy/sell");
    const qs = quickSaleAdjustment(openingShares, [
      { kind: "buy", shares: Number(buy[1]), amountNzd: num(buy[2]) },
      { kind: "sell", shares: Number(sell[1]), amountNzd: num(sell[2]) },
    ]);
    const fdr = fdrForHolding({ openingNzd: moneyIn(byId.G05.inputs.opening_mv), quickSaleNzd: qs.quickSaleAdjustmentNzd });
    prove("G05", { quick_sale: money(qs.quickSaleAdjustmentNzd), fdr: money(fdr) });
  });

  it("G06 CV portfolio loss floored at zero", () => {
    const a = openClose(String(byId.G06.inputs.A));
    const b = openClose(String(byId.G06.inputs.B));
    const { totals, choice } = portfolioChoice([
      { ticker: "A", open: a.open, close: a.close },
      { ticker: "B", open: b.open, close: b.close },
    ]);
    prove("G06", {
      cv_raw: money(totals.cvNzd),
      method: choice?.method ?? "n/a",
      fif_income: money(choice?.incomeNzd),
    });
    expect(fifPortfolioIncome([
      { openingNzd: a.open, closingNzd: a.close },
      { openingNzd: b.open, closingNzd: b.close },
    ]).lowerNzd).toBe(0);
  });

  it("G07 IR461 Bill Murphy example", () => {
    const names = ["A", "B", "C"] as const;
    const { totals, choice } = portfolioChoice(names.map((ticker) => ({ ticker, ...kPair(String(byId.G07.inputs[ticker])) })));
    prove("G07", {
      fdr: money(totals.fdrNzd),
      cv_raw: money(totals.cvNzd),
      method: choice?.method ?? "n/a",
      fif_income: money(choice?.incomeNzd),
    });
  });

  it("G08 CV lower than FDR, dividend counted in gains", () => {
    const { choice } = portfolioChoice([{
      ticker: "AAPL",
      open: moneyIn(byId.G08.inputs.open),
      close: moneyIn(byId.G08.inputs.close),
      dividend: moneyIn(byId.G08.inputs.dividend_gross_incl_fwt),
    }]);
    prove("G08", { method: choice?.method ?? "n/a", fif_income: money(choice?.incomeNzd) });
  });

  it("G09 ASX-exempt share excluded from the threshold", () => {
    // BHP is on the engine's indicative EX 35 list (ASX_FIF_EXEMPT). The case says "an ASX-exempt share".
    const rows = [
      trade("buy", "AAPL", "2025-05-01", moneyIn(byId.G09.inputs.us_cost)),
      trade("buy", "BHP.AX", "2025-05-01", moneyIn(byId.G09.inputs.asx_exempt_cost)),
      dividend("BHP.AX", "2025-09-01", moneyIn(byId.G09.inputs.asx_dividend_gross)),
    ];
    const paper = paperOf(rows);
    const ir3 = buildIr3Helper({ income: taxableIncome(rows, YEAR), fif: paper });
    const asx = ir3.lines.find((l) => l.jurisdiction === "AU");
    prove("G09", {
      attributing_peak_cost: money(paper.peakCostNzd),
      fif_applies: paper.threshold === "over",
      taxable_overseas_dividend: money(asx?.grossNzd),
    });
  });

  it("G10 mixed portfolio: US and UK attributing, NZ and ASX-exempt ignored", () => {
    const us = labeled(String(byId.G10.inputs.US));
    const uk = labeled(String(byId.G10.inputs.UK));
    const rows = [
      trade("buy", "AAPL", "2024-06-01", us.open, "USD"),
      trade("buy", "AAPL", "2025-08-01", us.bought, "USD"),
      dividend("AAPL", "2025-09-01", us.div),
      trade("buy", "VOD.L", "2024-06-01", uk.open, "USD"),
      dividend("VOD.L", "2025-10-01", uk.div),
      trade("buy", "FBU.NZ", "2024-06-01", 90000),
      trade("buy", "BHP.AX", "2024-06-01", 70000),
    ];
    const paper = paperOf(rows, [
      { ticker: "AAPL", openingNzd: us.open, closingNzd: us.close },
      { ticker: "VOD.L", openingNzd: uk.open, closingNzd: uk.close },
    ]);
    expect(paper.newZealand).toContain("FBU.NZ");
    expect(paper.australian.map((row) => row.ticker)).toContain("BHP.AX");
    expect(paper.attributing.map((row) => row.ticker).sort()).toEqual(["AAPL", "VOD.L"]);
    const totals = fifTotals(paper.attributing);
    const choice = individualFifIncome(totals.fdrNzd, totals.cvNzd);
    prove("G10", {
      fdr: money(totals.fdrNzd),
      cv: money(totals.cvNzd),
      method: choice?.method ?? "n/a",
      fif_income: money(choice?.incomeNzd),
    });
  });

  it("G11 FX day rate, 4dp-rounded rate, and the supplied average rate", () => {
    const cost = moneyIn(byId.G11.inputs.cost_usd);
    const dayRate = num(byId.G11.inputs.day_rate_nzd_per_usd);
    const avgRate = num(byId.G11.inputs.avg_15th_rate);
    // FIF lot cost uses the full trade rate (fifoLotCostNzd). roundFxRate is 4dp, display and some other books.
    const day = roundMoney(fifoLotCostNzd(1, cost, dayRate));
    const day4 = roundMoney(cost * roundFxRate(dayRate));
    const atAvg = roundMoney(fifoLotCostNzd(1, cost, avgRate));
    const booked = paperOf([usdBuy("AAPL", "2025-06-01", cost, dayRate)]);
    expect(money(booked.peakCostNzd), "working-paper peak at the day rate").toBe(money(day));
    prove("G11", {
      day_rate_nzd: money(day),
      day_rate_4dp_nzd: money(day4),
      difference: money(roundMoney(day - day4)),
      avg_rate_nzd: money(atAvg),
    });
  });

  it.todo("G11 EX 57(2)(b) does not build or offer the 15th-of-month average; the fixture supplies avg_15th_rate and fifoLotCostNzd only multiplies by it");

  it("G12 NZ cash dividend, full imputation, RWT 33%", () => {
    // buildIr3Helper drops .NZ dividends (IR3 question 17 is overseas). The cents live on rwtOnCashDividend.
    const cash = moneyIn(byId.G12.inputs.cash_dividend);
    const credit = moneyIn(byId.G12.inputs.imputation_credit);
    const rwt = rwtOnCashDividend(cash, credit, 0.33);
    prove("G12", {
      gross_dividend: money(rwt.grossNzd),
      rwt: money(rwt.rwtNzd),
      net_cash: money(rwt.netNzd),
      total_credits: money(roundMoney(credit + rwt.rwtNzd)),
    });
  });

  it.todo("G12 IR3 helper has no NZ imputation or RWT line (new-zealand dividends are skipped)");

  it("G13 foreign tax credit capped at NZ tax on FIF income", () => {
    const peak = moneyIn(byId.G13.inputs.peak_cost);
    const opening = moneyIn(byId.G13.inputs.opening_mv);
    const gross = moneyIn(byId.G13.inputs.us_dividend_gross);
    const fwt = moneyIn(byId.G13.inputs.us_fwt);
    const rate = percent(String(byId.G13.inputs.marginal_rate_assumed));
    const rows = [
      trade("buy", "AAPL", "2025-01-10", peak),
      dividend("AAPL", "2025-08-15", gross, fwt),
    ];
    const fif: FifPaper = paperOf(rows, [{ ticker: "AAPL", openingNzd: opening, closingNzd: null }]);
    const ir3 = buildIr3Helper({ income: taxableIncome(rows, YEAR), fif, marginalRate: rate });
    const line = ir3.lines.find((l) => l.incomeType === "FIF income");
    // code_today_would_show (300.00) is the research note for an uncapped credit.
    // foreignTaxCredit without the NZ-tax argument still returns that. The IR3 line is capped.
    const uncapped = foreignTaxCredit({ jurisdiction: "US", grossNzd: gross, taxPaidNzd: fwt });
    expect(money(uncapped), "treaty cap only").toBe(String(byId.G13.expected.code_today_would_show));
    expect(money(line?.creditNzd), "IR3 credit is not the uncapped note").not.toBe(String(byId.G13.expected.code_today_would_show));
    prove("G13", {
      fif_income: money(line?.grossNzd),
      credit_allowed: money(line?.creditNzd),
    });
  });
});

function labeled(text: string): { open: number; close: number; div: number; bought: number } {
  const bag = new Map<string, number>();
  for (const match of text.matchAll(/([a-z]+)\s+(-?\d[\d,]*(?:\.\d+)?)/g)) bag.set(match[1], num(match[2]));
  for (const key of ["open", "close", "div"]) {
    if (!bag.has(key)) throw new Error(`${key} missing in ${text}`);
  }
  return { open: bag.get("open")!, close: bag.get("close")!, div: bag.get("div")!, bought: bag.get("bought") ?? 0 };
}

function percent(text: string): number {
  const match = text.match(/(\d+(?:\.\d+)?)%/);
  if (!match) throw new Error(`percent missing in ${text}`);
  return Number(match[1]) / 100;
}
