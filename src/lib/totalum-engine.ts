/**
 * The Headmaster — cross-asset portfolio synthesis, optimisation, scenario & stress engine.
 *
 * This is the deterministic brain behind AetherForge's third flagship agent,
 * "The Headmaster — Portfolio Planning and Strategies". Where Stox reasons about
 * equities and Koins about crypto, The Headmaster unifies EVERYTHING the member owns — NZX/ASX/US
 * equities, digital assets and physical precious metals — into a single NZD-based
 * wealth system and then reasons across it:
 *
 *   • Portfolio Synthesis   — unified positions, asset-class allocation, weights
 *   • Concentration & Risk  — Herfindahl (HHI), single-name/asset-class risks
 *   • Scenario Simulator    — bull / base / bear pathways over 7/30/90d & 12mo
 *   • Stress Testing        — crypto winter, equity correction, risk-off flights
 *   • Strategy Builder      — goal-based model portfolios + rebalancing to target
 *
 * PURE module — no server-only imports, safe on client and server. The caller
 * supplies already-fetched live inputs (metals spot + FX), so this file never
 * performs I/O and stays perfectly deterministic and unit-testable.
 */

import { computeSummary, type Stock } from "@/lib/portfolio";
import {
  convertCurrency,
  BASELINE_FX_TO_NZD,
  type FxRatesToNZD,
} from "@/lib/currency";
import { bullionNzdPerOz, deskMarkedNzd, isBullionHolding } from "@/lib/metal-valuation";
import { buildAllocationPlan, type AllocationPlan, type IllustrativeAction } from "@/lib/headmaster-trust";
import { sleeveFillNotes, type SleevePickSource } from "@/lib/sleeve-fill";

/* ------------------------------------------------------------------ *
 * Inputs
 * ------------------------------------------------------------------ */

export type MetalKey = "gold" | "silver";

/** A member's physical precious-metal holding (as stored in `precious_metal`). */
export interface MetalHolding {
  _id: string;
  metal: MetalKey;
  ounces: number;
  /** Purchase price per troy ounce, stored in NZD. */
  purchase_price_per_oz: number;
}

/** Minimal spot shape (kept local so we never import the server-only metals lib). */
export interface MetalsSpotLite {
  gold: { nzdPerOz: number; usdPerOz: number };
  silver: { nzdPerOz: number; usdPerOz: number };
  live: boolean;
  asOf: string;
}

export interface SynthesisInput {
  stocks: Stock[];
  metals: MetalHolding[];
  spot: MetalsSpotLite;
  /** Live FX (1 unit → NZD); defaults to the baseline table. */
  fxToNZD?: FxRatesToNZD;
  /**
   * Member cash balance in NZD (from the Transaction Ledger). When present and
   * > 0 it is included as a Cash sleeve so cash-only / cash-heavy books are
   * synthesised and Strategy Builder works without requiring holdings.
   */
  cashBalanceNZD?: number;
}

/* ------------------------------------------------------------------ *
 * Output types
 * ------------------------------------------------------------------ */

export type AssetClassKey = "equities" | "crypto" | "metals" | "cash";

export const CLASS_META: Record<
  AssetClassKey,
  { label: string; color: string; blurb: string }
> = {
  equities: { label: "Equities", color: "#10b981", blurb: "NZX · ASX · global stocks" },
  crypto: { label: "Crypto", color: "#f59e0b", blurb: "Digital assets" },
  metals: { label: "Precious Metals", color: "#eab308", blurb: "Gold & silver" },
  cash: { label: "Cash", color: "#64748b", blurb: "Ledger cash and liquidity reserve" },
};

export interface UnifiedPosition {
  key: string;
  label: string;
  sublabel?: string;
  assetClass: AssetClassKey;
  valueNZD: number;
  costNZD: number;
  gainNZD: number;
  gainPct: number;
  weight: number; // % of total portfolio value
}

export interface ClassAllocation {
  assetClass: AssetClassKey;
  label: string;
  color: string;
  valueNZD: number;
  costNZD: number;
  weight: number; // %
  positions: number;
}

export interface ConcentrationRisk {
  label: string;
  weight: number;
  note: string;
  severity: "high" | "medium";
}

export interface ScenarioPoint {
  horizon: string; // "7D" | "30D" | "90D" | "12M"
  days: number;
  bullPct: number;
  basePct: number;
  bearPct: number;
  bullValue: number;
  baseValue: number;
  bearValue: number;
  bullPnl: number;
  basePnl: number;
  bearPnl: number;
}

export interface StressTest {
  key: string;
  name: string;
  description: string;
  impactNZD: number;
  impactPct: number;
  newValueNZD: number;
  severity: "low" | "medium" | "high";
}

export type GoalKey =
  | "aggressive_growth"
  | "balanced_growth"
  | "income_growth"
  | "capital_preservation"
  | "preservation_crypto"
  | "conservative_growth"
  | "high_risk_high_reward";

export interface ModelPortfolio {
  key: GoalKey;
  name: string;
  description: string;
  riskLabel: string;
  targets: Record<AssetClassKey, number>; // % weights, sum = 100
}

export interface RebalanceMove {
  assetClass: AssetClassKey;
  label: string;
  color: string;
  currentWeight: number;
  targetWeight: number;
  driftPct: number; // current - target (positive = overweight)
  /** Illustrative skeleton move. Not an order. */
  action: IllustrativeAction;
  /** Absolute whole dollars. Same object as AllocationPlan. */
  amountNZD: number;
}

export interface StrategyBlueprint {
  goal: GoalKey;
  name: string;
  description: string;
  riskLabel: string;
  targets: Record<AssetClassKey, number>;
  entryRules: string[];
  exitRules: string[];
  riskParameters: {
    maxPositionWeight: number;
    stopLossPct: number;
    cashBufferPct: number;
    rebalanceCadence: string;
  };
  rebalance: RebalanceMove[];
  /** Single calculation for retained cash, class amounts, and the narrative. */
  plan: AllocationPlan;
  /** Same text as plan.formula. */
  formula: string;
  projectedReturnPct: number;
  projectedVolPct: number;
  narrative: string;
  /** Unfilled sleeve amounts when the sized Stox or Koins names cannot reach the target. */
  sleeveNotes: string[];
}

export interface TotalumSynthesis {
  baseCurrency: "NZD";
  totalValueNZD: number;
  totalCostNZD: number;
  totalGainNZD: number;
  totalGainPct: number;
  positions: UnifiedPosition[];
  classAllocation: ClassAllocation[];
  hhi: number; // 0-10000 (Herfindahl over individual positions)
  concentrationLabel: string;
  diversificationScore: number; // 0-100
  /** Cash is the whole book. Do not score it as concentration. */
  uninvestedBook: boolean;
  concentrationRisks: ConcentrationRisk[];
  correlationNotes: string[];
  expectedAnnualReturnPct: number;
  expectedAnnualVolPct: number;
  scenarios: ScenarioPoint[];
  stressTests: StressTest[];
  models: ModelPortfolio[];
  metalsLive: boolean;
  asOf: string;
  spot: { goldNzdPerOz: number; silverNzdPerOz: number };
  /** Ledger cash in NZD (0 when none). Included in totalValueNZD when > 0. */
  cashBalanceNZD: number;
  /**
   * Unfilled sleeve amounts for the default balanced-growth skeleton.
   * The same sentences the Strategy tab shows when that goal is selected.
   */
  sleeveNotes?: string[];
  /**
   * True only when the book has no securities, no metals AND no cash.
   * Cash-only members are NOT empty — Strategy Builder and Strategist work.
   */
  isEmpty: boolean;
}

/* ------------------------------------------------------------------ *
 * Capital-market assumptions (annualised) per asset class.
 * Deliberately conservative, transparent priors — the engine is honest that
 * these are model assumptions, not forecasts.
 * ------------------------------------------------------------------ */

const CMA: Record<AssetClassKey, { ret: number; vol: number }> = {
  equities: { ret: 0.09, vol: 0.16 },
  crypto: { ret: 0.32, vol: 0.72 },
  metals: { ret: 0.06, vol: 0.18 },
  cash: { ret: 0.04, vol: 0.01 },
};

/** Annual planning return, in percent, taken from the capital-market assumptions above. */
export function planningAssumptionPct(assetClass: "equities" | "crypto" | "metals"): number {
  return Math.round(CMA[assetClass].ret * 100);
}

export const MODEL_PORTFOLIOS: ModelPortfolio[] = [
  {
    key: "aggressive_growth",
    name: "Aggressive Growth",
    description: "Maximum compounding — heavy risk-asset tilt, small metals hedge.",
    riskLabel: "High Risk",
    targets: { equities: 45, crypto: 45, metals: 5, cash: 5 },
  },
  {
    key: "balanced_growth",
    name: "Balanced Growth",
    description: "Growth core with a real-asset ballast and a healthy cash buffer.",
    riskLabel: "Balanced",
    targets: { equities: 55, crypto: 20, metals: 15, cash: 10 },
  },
  {
    key: "income_growth",
    name: "Income + Growth",
    description: "Quality equities lead, metals for stability, minimal crypto.",
    riskLabel: "Moderate",
    targets: { equities: 65, crypto: 5, metals: 20, cash: 10 },
  },
  {
    key: "capital_preservation",
    name: "Capital Preservation",
    description: "Protect capital first — heavy metals & cash, defensive equity sleeve.",
    riskLabel: "Low Risk",
    targets: { equities: 35, crypto: 0, metals: 40, cash: 25 },
  },
  {
    key: "preservation_crypto",
    name: "Preservation + Crypto Exposure",
    description: "Capital-preservation backbone with a deliberate asymmetric crypto sleeve.",
    riskLabel: "Low-Moderate",
    targets: { equities: 40, crypto: 10, metals: 35, cash: 15 },
  },
  {
    key: "conservative_growth",
    name: "Conservative Growth",
    description: "Steady compounding with a large cash buffer — suited to cash-heavy books building gradually.",
    riskLabel: "Low-Moderate",
    targets: { equities: 45, crypto: 5, metals: 20, cash: 30 },
  },
  {
    key: "high_risk_high_reward",
    name: "High Risk High Reward",
    description: "Maximum asymmetric upside — concentrate into equities & crypto, minimal cash buffer.",
    riskLabel: "Very High Risk",
    targets: { equities: 40, crypto: 50, metals: 5, cash: 5 },
  },
];

export function modelByKey(key?: string | null): ModelPortfolio | undefined {
  return MODEL_PORTFOLIOS.find((m) => m.key === key);
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function round(v: number, dp = 2): number {
  if (!isFinite(v)) return 0;
  const f = Math.pow(10, dp);
  return Math.round(v * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const HORIZONS: { horizon: string; days: number }[] = [
  { horizon: "7D", days: 7 },
  { horizon: "30D", days: 30 },
  { horizon: "90D", days: 90 },
  { horizon: "12M", days: 365 },
];

/* ------------------------------------------------------------------ *
 * Core: build the unified cross-asset synthesis
 * ------------------------------------------------------------------ */

export function buildSynthesis(input: SynthesisInput): TotalumSynthesis {
  const fx = input.fxToNZD ?? BASELINE_FX_TO_NZD;
  const stocks = input.stocks ?? [];
  const metals = input.metals ?? [];
  const spot = input.spot;

  // Ledger bullion (asset_type metal / GOLD / SILVER) is troy ounces. Mark it at
  // NZD spot — never at current_price, which may be the Yahoo GOLD equity quote.
  const securities = stocks.filter((s) => !isBullionHolding(s.asset_type, s.ticker));
  const bullionLots = stocks.filter((s) => isBullionHolding(s.asset_type, s.ticker));

  // Equities + crypto come from the shared portfolio engine (already NZD-based).
  const summary = computeSummary(securities, { baseCurrency: "NZD", fxToNZD: fx });

  const positions: UnifiedPosition[] = [];

  summary.holdings.forEach((h) => {
    const assetClass: AssetClassKey = h.asset_type === "crypto" ? "crypto" : "equities";
    const costNZD = convertCurrency(h.costBasis, h.currency, "NZD", fx);
    const valueNZD = h.baseValue;
    positions.push({
      key: `stk_${h._id}`,
      label: h.ticker,
      sublabel: h.company_name || undefined,
      assetClass,
      valueNZD: round(valueNZD),
      costNZD: round(costNZD),
      gainNZD: round(valueNZD - costNZD),
      gainPct: costNZD > 0 ? round(((valueNZD - costNZD) / costNZD) * 100) : 0,
      weight: 0,
    });
  });

  // Gold/silver bought through the Transaction Center live on the stock table.
  bullionLots.forEach((h) => {
    const ounces = Number(h.shares) || 0;
    const spotPx = bullionNzdPerOz(h.ticker, spot);
    const mark = spotPx > 0 ? spotPx : Number(h.purchase_price) || 0;
    const valueNZD = ounces * mark;
    const costNZD = ounces * (Number(h.purchase_price) || 0);
    positions.push({
      key: `stk_${h._id}`,
      label: h.ticker,
      sublabel: h.company_name || `${ounces} oz`,
      assetClass: "metals",
      valueNZD: round(valueNZD),
      costNZD: round(costNZD),
      gainNZD: round(valueNZD - costNZD),
      gainPct: costNZD > 0 ? round(((valueNZD - costNZD) / costNZD) * 100) : 0,
      weight: 0,
    });
  });

  // Precious metals — value on today's spot, cost from the stored purchase price.
  // A zero NZ$/oz means no sourced rate. Use the price paid, the same way ledger
  // bullion lots do, and leave the lot out when there is no last-good mark.
  metals.forEach((m) => {
    const ounces = Number(m.ounces) || 0;
    const nzdPerOz = m.metal === "gold" ? spot.gold.nzdPerOz : spot.silver.nzdPerOz;
    const marked = deskMarkedNzd(ounces, nzdPerOz, m.purchase_price_per_oz);
    if (marked == null) return;
    const valueNZD = marked;
    const costNZD = ounces * (Number(m.purchase_price_per_oz) || 0);
    positions.push({
      key: `met_${m._id}`,
      label: m.metal === "gold" ? "Gold" : "Silver",
      sublabel: `${ounces} oz`,
      assetClass: "metals",
      valueNZD: round(valueNZD),
      costNZD: round(costNZD),
      gainNZD: round(valueNZD - costNZD),
      gainPct: costNZD > 0 ? round(((valueNZD - costNZD) / costNZD) * 100) : 0,
      weight: 0,
    });
  });

  // Ledger cash (NZD). Cash-only books are synthesised so Strategy Builder and
  // Strategist work without requiring other holdings first.
  const cashBalanceNZD = round(Math.max(0, Number(input.cashBalanceNZD) || 0));
  if (cashBalanceNZD > 0) {
    positions.push({
      key: "cash_nzd",
      label: "Cash (NZ$)",
      sublabel: "Transaction ledger",
      assetClass: "cash",
      valueNZD: cashBalanceNZD,
      costNZD: cashBalanceNZD,
      gainNZD: 0,
      gainPct: 0,
      weight: 0,
    });
  }

  const totalValueNZD = round(positions.reduce((s, p) => s + p.valueNZD, 0));
  const totalCostNZD = round(positions.reduce((s, p) => s + p.costNZD, 0));
  const totalGainNZD = round(totalValueNZD - totalCostNZD);
  const totalGainPct = totalCostNZD > 0 ? round((totalGainNZD / totalCostNZD) * 100) : 0;

  positions.forEach((p) => {
    p.weight = totalValueNZD > 0 ? round((p.valueNZD / totalValueNZD) * 100) : 0;
  });
  positions.sort((a, b) => b.valueNZD - a.valueNZD);

  // Asset-class allocation (includes cash when present).
  const classKeys: AssetClassKey[] = ["equities", "crypto", "metals", "cash"];
  const classAllocation: ClassAllocation[] = classKeys
    .map((key) => {
      const inClass = positions.filter((p) => p.assetClass === key);
      const value = round(inClass.reduce((s, p) => s + p.valueNZD, 0));
      const cost = round(inClass.reduce((s, p) => s + p.costNZD, 0));
      return {
        assetClass: key,
        label: CLASS_META[key].label,
        color: CLASS_META[key].color,
        valueNZD: value,
        costNZD: cost,
        weight: totalValueNZD > 0 ? round((value / totalValueNZD) * 100) : 0,
        positions: inClass.length,
      };
    })
    .filter((c) => c.valueNZD > 0);

  // Herfindahl concentration index over individual positions (0-10000).
  const hhi = round(
    positions.reduce((s, p) => s + Math.pow(p.weight, 2), 0),
    0
  );
  const investedPositions = positions.filter((p) => p.assetClass !== "cash");
  const uninvestedBook = investedPositions.length === 0 && totalValueNZD > 0;

  // Diversification score: reward multiple classes + low HHI.
  const classCount = classAllocation.length;
  const hhiScore = clamp(100 - (hhi - 1000) / 60, 0, 100);
  const classScore = clamp((classCount / 4) * 100, 0, 100);
  const diversificationScore = round(clamp(0.65 * hhiScore + 0.35 * classScore, 0, 100), 0);
  const concentrationLabel = uninvestedBook
    ? "Not yet invested"
    : diversificationScore >= 75
      ? "Well Diversified"
      : diversificationScore >= 50
        ? "Moderate"
        : diversificationScore >= 25
          ? "Concentrated"
          : "Highly Concentrated";

  // Concentration risks — single names >25% and asset classes >70%.
  // An all-cash book is not invested, so it gets one note instead of two 100% lines.
  const concentrationRisks: ConcentrationRisk[] = [];
  if (uninvestedBook) {
    const cash = positions.find((p) => p.assetClass === "cash");
    concentrationRisks.push({
      label: cash?.label ?? "Cash (NZ$)",
      weight: cash?.weight ?? 100,
      note: "Not yet invested. Cash is the whole book, so this is not a concentration score.",
      severity: "medium",
    });
  }
  if (!uninvestedBook) positions.forEach((p) => {
    if (p.assetClass === "cash") {
      if (p.weight >= 25) {
        concentrationRisks.push({
          label: p.label,
          weight: p.weight,
          note: `${p.label} is ${p.weight.toFixed(1)}% of total wealth. Cash is a liquidity reserve in this synthesis, not a single-name market position.`,
          severity: "medium",
        });
      }
      return;
    }
    if (p.weight >= 25) {
      concentrationRisks.push({
        label: p.label,
        weight: p.weight,
        note: `${p.label} is ${p.weight.toFixed(1)}% of total wealth — a single-position shock hits the whole book.`,
        severity: p.weight >= 40 ? "high" : "medium",
      });
    }
  });
  if (!uninvestedBook) classAllocation.forEach((c) => {
    if (c.assetClass === "cash" && c.weight >= 70) {
      concentrationRisks.push({
        label: `${c.label} class`,
        weight: c.weight,
        note: `${c.weight.toFixed(1)}% of the portfolio is cash. That is a liquidity reserve, recorded here as a fact.`,
        severity: "medium",
      });
      return;
    }
    if (c.weight >= 70) {
      concentrationRisks.push({
        label: `${c.label} class`,
        weight: c.weight,
        note: `${c.weight.toFixed(1)}% of the portfolio sits in ${c.label.toLowerCase()} — limited cross-asset diversification.`,
        severity: c.weight >= 85 ? "high" : "medium",
      });
    }
  });

  // Correlation notes (qualitative, deterministic).
  const correlationNotes = uninvestedBook
    ? ["Not yet invested. Correlation is not scored until the book holds a market position."]
    : buildCorrelationNotes(classAllocation);

  // Expected return and volatility from DEPLOYED sleeves only.
  // Ledger cash is not a returning asset: a cash book must not print the
  // cash capital-market yield or a profitable bear case on money that is
  // still sitting undeployed.
  const wByClass: Record<AssetClassKey, number> = { equities: 0, crypto: 0, metals: 0, cash: 0 };
  classAllocation.forEach((c) => {
    wByClass[c.assetClass] = c.weight / 100;
  });
  const deployed: AssetClassKey[] = ["equities", "crypto", "metals"];
  const expReturn = deployed.reduce((s, k) => s + wByClass[k] * CMA[k].ret, 0);
  const expVol = deployed.reduce((s, k) => s + wByClass[k] * CMA[k].vol, 0);
  const expectedAnnualReturnPct = round(expReturn * 100, 1);
  const expectedAnnualVolPct = round(expVol * 100, 1);

  const scenarios = buildScenarios(totalValueNZD, expReturn, expVol);
  const stressTests = buildStressTests(totalValueNZD, wByClass);

  return {
    baseCurrency: "NZD",
    totalValueNZD,
    totalCostNZD,
    totalGainNZD,
    totalGainPct,
    positions,
    classAllocation,
    hhi,
    concentrationLabel,
    diversificationScore,
    uninvestedBook,
    concentrationRisks,
    correlationNotes,
    expectedAnnualReturnPct,
    expectedAnnualVolPct,
    scenarios,
    stressTests,
    models: MODEL_PORTFOLIOS,
    metalsLive: spot.live,
    asOf: spot.asOf,
    spot: { goldNzdPerOz: round(spot.gold.nzdPerOz), silverNzdPerOz: round(spot.silver.nzdPerOz) },
    cashBalanceNZD,
    sleeveNotes: [],
    // Empty only when there is nothing to plan with — cash alone is enough.
    isEmpty: totalValueNZD <= 0,
  };
}

function buildCorrelationNotes(alloc: ClassAllocation[]): string[] {
  const notes: string[] = [];
  const has = (k: AssetClassKey) => alloc.some((c) => c.assetClass === k && c.weight > 0);
  const w = (k: AssetClassKey) => alloc.find((c) => c.assetClass === k)?.weight ?? 0;

  if (has("equities") && has("crypto")) {
    notes.push(
      "Equities and crypto have become increasingly correlated in risk-off events — both can sell off together, so they diversify less than they appear during drawdowns."
    );
  }
  if (has("metals")) {
    notes.push(
      "Precious metals are your natural hedge — gold in particular is historically negatively correlated with risk assets during flights to safety."
    );
  } else {
    notes.push(
      "You hold no precious-metals hedge. A gold/silver sleeve is negatively correlated with equities & crypto in crises and can cushion drawdowns."
    );
  }
  if (w("crypto") >= 40) {
    notes.push(
      "Crypto dominates your risk budget. Its ~70% annualised volatility drives most of the portfolio's swing — size it deliberately."
    );
  }
  return notes;
}

function buildScenarios(total: number, expReturn: number, expVol: number): ScenarioPoint[] {
  const Z = 1.0; // ~1 standard deviation band for bull/bear
  return HORIZONS.map(({ horizon, days }) => {
    const t = days / 365;
    const drift = expReturn * t;
    const band = expVol * Math.sqrt(t) * Z;
    const basePct = round(drift * 100, 2);
    const bullPct = round((drift + band) * 100, 2);
    const bearPct = round((drift - band) * 100, 2);
    const baseValue = round(total * (1 + drift));
    const bullValue = round(total * (1 + drift + band));
    const bearValue = round(total * (1 + drift - band));
    return {
      horizon,
      days,
      basePct,
      bullPct,
      bearPct,
      baseValue,
      bullValue,
      bearValue,
      basePnl: round(baseValue - total),
      bullPnl: round(bullValue - total),
      bearPnl: round(bearValue - total),
    };
  });
}

interface Shock {
  key: string;
  name: string;
  description: string;
  moves: Partial<Record<AssetClassKey, number>>; // fractional shock per class
}

const STRESS_SHOCKS: Shock[] = [
  {
    key: "crypto_winter",
    name: "Crypto Winter",
    description: "Digital assets fall 45% in a prolonged bear market.",
    moves: { crypto: -0.45 },
  },
  {
    key: "equity_correction",
    name: "Equity Correction",
    description: "Global equities correct 15% on a growth scare.",
    moves: { equities: -0.15 },
  },
  {
    key: "risk_off_flight",
    name: "Risk-Off Flight to Safety",
    description: "Equities −10%, crypto −25%, gold catches a +8% safe-haven bid.",
    moves: { equities: -0.1, crypto: -0.25, metals: 0.08 },
  },
  {
    key: "severe_drawdown",
    name: "Severe Market Drawdown",
    description: "A 2008/2022-style shock: equities −25%, crypto −55%, metals −5%.",
    moves: { equities: -0.25, crypto: -0.55, metals: -0.05 },
  },
  {
    key: "gold_rally",
    name: "Precious-Metals Rally",
    description: "Monetary debasement drives gold & silver +20%.",
    moves: { metals: 0.2 },
  },
];

function buildStressTests(
  total: number,
  wByClass: Record<AssetClassKey, number>
): StressTest[] {
  if (total <= 0) return [];
  return STRESS_SHOCKS.map((shock) => {
    let impact = 0;
    (Object.keys(shock.moves) as AssetClassKey[]).forEach((k) => {
      impact += total * wByClass[k] * (shock.moves[k] || 0);
    });
    const impactPct = round((impact / total) * 100, 2);
    const absPct = Math.abs(impactPct);
    return {
      key: shock.key,
      name: shock.name,
      description: shock.description,
      impactNZD: round(impact),
      impactPct,
      newValueNZD: round(total + impact),
      severity: absPct >= 15 ? "high" : absPct >= 6 ? "medium" : "low",
    };
  });
}

/* ------------------------------------------------------------------ *
 * Strategy Builder — allocation skeleton from one cash/class calculation
 * ------------------------------------------------------------------ */

export function buildStrategy(
  synthesis: TotalumSynthesis,
  goal: GoalKey,
  picks?: SleevePickSource
): StrategyBlueprint {
  const model = modelByKey(goal) ?? MODEL_PORTFOLIOS[1];
  const total = synthesis.totalValueNZD;
  const classes: AssetClassKey[] = ["equities", "crypto", "metals", "cash"];

  // Projected characteristics of the TARGET allocation.
  const tFrac = (k: AssetClassKey) => model.targets[k] / 100;
  const deployedTarget: AssetClassKey[] = ["equities", "crypto", "metals"];
  const projReturn = round(
    deployedTarget.reduce((s, k) => s + tFrac(k) * CMA[k].ret, 0) * 100,
    1
  );
  const projVol = round(
    deployedTarget.reduce((s, k) => s + tFrac(k) * CMA[k].vol, 0) * 100,
    1
  );

  const riskParameters = riskParamsForGoal(goal);
  const { entryRules, exitRules } = rulesForGoal(goal, riskParameters);

  const plan = buildAllocationPlan({
    totalValueNZD: total,
    cashBalanceNZD: synthesis.cashBalanceNZD,
    classes: classes.map((key) => {
      const row = synthesis.classAllocation.find((c) => c.assetClass === key);
      return {
        assetClass: key,
        label: CLASS_META[key].label,
        color: CLASS_META[key].color,
        valueNZD: row?.valueNZD ?? (key === "cash" ? synthesis.cashBalanceNZD : 0),
      };
    }),
    targets: model.targets,
    modelName: model.name,
    riskLabel: model.riskLabel,
    projectedReturnPct: projReturn,
    projectedVolPct: projVol,
  });

  const sleeveNotes = sleeveFillNotes({
    totalNZD: total,
    maxPositionWeightPct: riskParameters.maxPositionWeight,
    moves: plan.moves.map((move) => ({
      assetClass: move.assetClass,
      targetValueNZD: move.targetValueNZD,
      currentValueNZD: move.currentValueNZD,
    })),
    picks,
  });

  const rebalance: RebalanceMove[] = plan.moves.map((m) => ({
    assetClass: m.assetClass,
    label: m.label,
    color: m.color,
    currentWeight: m.currentWeight,
    targetWeight: m.targetWeight,
    driftPct: m.driftPct,
    action: m.action,
    amountNZD: m.amountNZD,
  }));

  return {
    goal,
    name: model.name,
    description: model.description,
    riskLabel: model.riskLabel,
    targets: model.targets,
    entryRules,
    exitRules,
    riskParameters,
    rebalance,
    plan,
    formula: plan.formula,
    projectedReturnPct: projReturn,
    projectedVolPct: projVol,
    narrative: plan.narrative,
    sleeveNotes,
  };
}

/** Sleeve sentences for Synthesis. Same helper the Strategy tab uses, on the default goal. */
export function sleeveNotesForSynthesis(synthesis: TotalumSynthesis, picks?: SleevePickSource): string[] {
  if (synthesis.isEmpty || !picks) return [];
  return buildStrategy(synthesis, "balanced_growth", picks).sleeveNotes;
}

function riskParamsForGoal(goal: GoalKey): StrategyBlueprint["riskParameters"] {
  switch (goal) {
    case "aggressive_growth":
      return { maxPositionWeight: 25, stopLossPct: 12, cashBufferPct: 5, rebalanceCadence: "Monthly" };
    case "balanced_growth":
      return { maxPositionWeight: 20, stopLossPct: 10, cashBufferPct: 10, rebalanceCadence: "Quarterly" };
    case "income_growth":
      return { maxPositionWeight: 15, stopLossPct: 8, cashBufferPct: 10, rebalanceCadence: "Quarterly" };
    case "capital_preservation":
      return { maxPositionWeight: 12, stopLossPct: 6, cashBufferPct: 25, rebalanceCadence: "Semi-annual" };
    case "preservation_crypto":
      return { maxPositionWeight: 15, stopLossPct: 8, cashBufferPct: 15, rebalanceCadence: "Quarterly" };
    case "conservative_growth":
      return { maxPositionWeight: 12, stopLossPct: 7, cashBufferPct: 30, rebalanceCadence: "Quarterly" };
    case "high_risk_high_reward":
      return { maxPositionWeight: 30, stopLossPct: 15, cashBufferPct: 5, rebalanceCadence: "Monthly" };
  }
}

function rulesForGoal(
  goal: GoalKey,
  rp: StrategyBlueprint["riskParameters"]
): { entryRules: string[]; exitRules: string[] } {
  const common = {
    entry: [
      `Illustrative position cap: ${rp.maxPositionWeight}% of total wealth in this skeleton.`,
      `Retained cash in this skeleton is the ${rp.cashBufferPct}% cash target shown in the allocation table. That balance is not an amount to deploy.`,
      "If a sleeve were increased, this skeleton assumes two or three tranches rather than one fill.",
    ],
    exit: [
      `Illustrative review band: about ${rp.stopLossPct}% below cost is a point to revisit the scenario, not an order.`,
      `Compare live weights with this skeleton on a ${rp.rebalanceCadence.toLowerCase()} cadence.`,
      "A position more than 5 percentage points above its skeleton weight is an illustrative reduce case.",
    ],
  };
  switch (goal) {
    case "aggressive_growth":
      return {
        entryRules: [
          "This higher-risk skeleton leans on names already in the book, sized inside the position cap.",
          ...common.entry,
          "The pathway assumes further size only while that higher-risk case still fits the skeleton.",
        ],
        exitRules: [
          "The pathway leaves room for winning sleeves to stay inside the cap, using a trailing review band rather than a fixed profit target.",
          ...common.exit,
        ],
      };
    case "capital_preservation":
      return {
        entryRules: [
          "The preservation pathway favours defensive, cash-generative equity sectors already represented, or leaves the sleeve unchanged.",
          "The skeleton anchors a large gold and silver weight as a crisis hedge.",
          ...common.entry,
        ],
        exitRules: [
          "The preservation pathway treats the first flagged weakness as a review point.",
          ...common.exit,
        ],
      };
    case "preservation_crypto":
      return {
        entryRules: [
          "The pathway builds the preservation core (metals and equities) in the skeleton before the crypto sleeve.",
          "The crypto weight is an asymmetric sleeve, sized so a large drawdown stays inside the scenario.",
          ...common.entry,
        ],
        exitRules: [
          "Crypto strength in this pathway is a point to check the sleeve against its target weight.",
          ...common.exit,
        ],
      };
    case "conservative_growth":
      return {
        entryRules: [
          "The pathway moves cash toward quality equities and a metals ballast in tranches, never as the full balance.",
          "Illustrative names, if any, stay inside current holdings unless a watchlist was requested.",
          ...common.entry,
        ],
        exitRules: [
          "The pathway protects the retained-cash target first and illustrates reducing risk assets only when they exceed target weights.",
          ...common.exit,
        ],
      };
    case "high_risk_high_reward":
      return {
        entryRules: [
          "This higher-risk skeleton concentrates the target mix in equities and crypto, still inside the position cap and retained-cash target.",
          "The pathway accepts elevated volatility and sizes sleeves so a severe drawdown stays inside the scenario.",
          ...common.entry,
        ],
        exitRules: [
          "A broken momentum path is a review point for rotating the skeleton, not an order.",
          ...common.exit,
        ],
      };
    default:
      return {
        entryRules: [
          "The skeleton holds a diversified core across at least three asset classes.",
          ...common.entry,
        ],
        exitRules: [...common.exit],
      };
  }
}
