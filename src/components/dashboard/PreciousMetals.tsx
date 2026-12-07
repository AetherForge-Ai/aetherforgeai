"use client";

import { scrollRegionProps } from "@/lib/focus-trap";
import Image from "next/image";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import {
  acceptAccountPayload,
  getAccountEpoch,
  responseUserId,
  trackAccountRequest,
} from "@/lib/account-identity";
import { formatMoney, formatNzd, formatSignedMoney, formatSignedPercent, freshQuotedFill, roundMoney } from "@/lib/currency";
import { metalUpdatedPhrase } from "@/lib/market-freshness";
import { openRecordTransaction } from "@/lib/open-transaction";
import { buildTradePreview, type TradePreview } from "@/lib/trade-preview";
import { bumpHoldingsGeneration } from "@/lib/holdings-generation";
import { useTradeReviewGate } from "@/lib/trade-review-gate";
import { TradeReview } from "@/components/dashboard/TradeReview";
import { deskTodayNzd, heldMetalRows, visibleBullionLots, type MetalSpotPerOz } from "@/lib/metal-valuation";
import { METAL_SPOT_DOWN, shownMetalSpot } from "@/lib/metal-spot-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import {
  Coins,
  Gem,
  Plus,
  Loader2,
  TrendingUp,
  TrendingDown,
  RefreshCw,
  BadgeCheck,
  Minus,
  Check,
  X,
} from "lucide-react";

type MetalKey = "gold" | "silver";

interface MetalHolding {
  _id: string;
  metal: MetalKey;
  ounces: number;
  purchase_price_per_oz: number;
}

interface MetalSpot {
  usdPerOz: number;
  nzdPerOz: number;
}

interface MetalsSpot {
  gold: MetalSpot;
  silver: MetalSpot;
  live: boolean;
  fxLive: boolean;
  asOf: string;
  quotedAt?: string | null;
}

const METAL_META: Record<MetalKey, { label: string; icon: React.ElementType; color: string; ring: string }> = {
  gold: { label: "Gold", icon: Coins, color: "text-[var(--gold)]", ring: "border-[var(--gold)]/40 bg-[var(--gold)]/10" },
  silver: { label: "Silver", icon: Gem, color: "text-slate-300", ring: "border-slate-400/40 bg-slate-400/10" },
};

/**
 * PreciousMetals — gold and silver on the paper book.
 * Free accounts record bullion through the transaction panel. Today's value
 * uses the current-day spot price in NZD when that feed has answered.
 */
export interface LedgerBullionLot {
  _id: string;
  ticker: string;
  asset_type?: string;
  company_name?: string;
  shares: number;
  purchase_price: number;
  current_price: number;
}

export function PreciousMetals({
  entitled,
  plan,
  onChanged,
  ledgerLots = [],
  ledgerReady = true,
  spot: parentSpot = null,
}: {
  entitled: boolean;
  plan?: string | null;
  /** Called after any buy/sell so the parent can refresh cash + the ledger. */
  onChanged?: () => void;
  /** GOLD/SILVER rows from the stock ledger (Transaction Centre buys). */
  ledgerLots?: LedgerBullionLot[];
  /** False while the parent stock book is still loading. */
  ledgerReady?: boolean;
  /** NZD troy-oz spot already loaded by the dashboard, if any. */
  spot?: (MetalSpotPerOz & { live?: boolean }) | null;
}) {
  const [metals, setMetals] = useState<MetalHolding[]>([]);
  const [spot, setSpot] = useState<MetalsSpot | null>(null);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [sellingId, setSellingId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deskReview, setDeskReview] = useState<
    | { side: "buy"; metal: MetalKey; ounces: number; price: number; preview: TradePreview }
    | { side: "sell"; id: string; preview: TradePreview }
    | null
  >(null);
  const {
    submittingRef,
    confirmReady,
    beginReviewGuard,
    armReview,
    disarmReview,
    claimCommit,
    releaseCommit,
  } = useTradeReviewGate();

  // Add-form state.
  const [metal, setMetal] = useState<MetalKey>("gold");
  const [ounces, setOunces] = useState("");
  const [price, setPrice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const tracked = trackAccountRequest();
    try {
      const res = await api.get<{ metals: MetalHolding[]; spot: MetalsSpot; user?: string }>(
        "/api/metals",
        { signal: tracked.signal },
      );
      if (res.aborted || tracked.epoch !== getAccountEpoch()) return;
      const echoed = responseUserId(res);
      if (res.status === 409 || res.error === "account-mismatch") {
        console.error("[metals] Discarding desk for other/stale user", {
          requestUserId: tracked.userId,
          responseUserId: echoed,
        });
        return;
      }
      if (res.ok && res.data) {
        if (
          !acceptAccountPayload({
            epoch: tracked.epoch,
            requestUserId: tracked.userId,
            responseUserId: echoed,
            rows: res.data.metals,
          })
        ) {
          console.error("[metals] Discarding desk for other/stale user", {
            requestUserId: tracked.userId,
            responseUserId: echoed,
          });
          return;
        }
        setMetals(res.data.metals || []);
        setSpot(res.data.spot);
        console.log("[metals] Loaded", res.data.metals?.length ?? 0, "holdings; spot live:", res.data.spot?.live);
        return;
      }
      // Desk list can be empty/forbidden while the public spot feed still works.
      const pub = await api.get<MetalsSpot>("/api/metals/spot", { signal: tracked.signal });
      if (!pub.aborted && tracked.epoch === getAccountEpoch() && pub.ok && pub.data) setSpot(pub.data);
      if (res.status !== 401) console.error("[metals] Load failed:", res.error);
    } finally {
      tracked.release();
      setLoading(false);
    }
  }, []);

  // Rewrite the ledger GOLD/SILVER current_price (often the stale equity print)
  // and tell the dashboard to reload KPIs.
  const refreshSpot = useCallback(async () => {
    await load();
    const refreshed = await api.post("/api/stocks/refresh", {});
    if (!refreshed.ok) {
      console.error("[metals] Refresh did not persist bullion marks:", refreshed.error);
    }
    onChanged?.();
  }, [load, onChanged]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!entitled) {
        setLoading(true);
        try {
          const pub = await api.get<MetalsSpot>("/api/metals/spot");
          if (!cancelled && pub.ok && pub.data) setSpot(pub.data);
        } finally {
          if (!cancelled) setLoading(false);
        }
        return;
      }
      await load();
    })();
    return () => {
      cancelled = true;
    };
  }, [entitled, load]);

  const effectiveSpot = spot ?? parentSpot;
  const spotLive = effectiveSpot?.live === true;
  const spotFor = useCallback(
    (m: MetalKey): number => (spotLive ? Number(effectiveSpot?.[m]?.nzdPerOz) || 0 : 0),
    [effectiveSpot, spotLive]
  );

  const ledgerRows = useMemo(
    () => visibleBullionLots(ledgerLots, [], effectiveSpot),
    [ledgerLots, effectiveSpot]
  );

  const totals = useMemo(() => {
    let value = 0;
    let cost = 0;
    let todayKnown = true;
    for (const h of metals) {
      cost += h.ounces * h.purchase_price_per_oz;
      const today = deskTodayNzd(h.ounces, spotFor(h.metal));
      if (today == null) todayKnown = false;
      else value += today;
    }
    for (const lot of ledgerRows) {
      cost += lot.ounces * lot.purchasePerOz;
      const today = deskTodayNzd(lot.ounces, spotFor(lot.metal));
      if (today == null) todayKnown = false;
      else value += lot.marketValueNZD;
    }
    if (!todayKnown) return { value: null as number | null, cost: roundMoney(cost), gain: null as number | null, gainPct: 0 };
    const gain = roundMoney(value - cost);
    const gainPct = cost > 0 ? (gain / cost) * 100 : 0;
    return { value: roundMoney(value), cost: roundMoney(cost), gain, gainPct };
  }, [metals, ledgerRows, spotFor]);

  async function readCashNzd(): Promise<number | null> {
    const tracked = trackAccountRequest();
    try {
      const res = await api.get<{ cashBalance?: number }>("/api/transactions", {
        signal: tracked.signal,
      });
      if (res.aborted || tracked.epoch !== getAccountEpoch()) return null;
      if (res.status === 409 || res.error === "account-mismatch") return null;
      if (!res.ok || !res.data || typeof res.data.cashBalance !== "number") return null;
      if (
        !acceptAccountPayload({
          epoch: tracked.epoch,
          requestUserId: tracked.userId,
          responseUserId: responseUserId(res),
        })
      ) {
        return null;
      }
      return res.data.cashBalance;
    } finally {
      tracked.release();
    }
  }

  function onBuyFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Enter and the Review button only open the review. They never write.
    if (deskReview?.side === "buy") return;
    void openBuyReview();
  }

  async function openBuyReview() {
    if (!beginReviewGuard() || adding) return;
    const oz = parseFloat(ounces);
    const pp = parseFloat(price);
    if (!isFinite(oz) || oz <= 0) return toast.error("Enter how many ounces you own.");
    if (!isFinite(pp) || pp <= 0) return toast.error("Enter the price per ounce you paid.");
    submittingRef.current = true;
    const cash = await readCashNzd();
    if (cash === null) {
      submittingRef.current = false;
      toast.error("Could not confirm this account's cash. Refresh and try again.");
      return;
    }
    setDeskReview({
      side: "buy",
      metal,
      ounces: oz,
      price: pp,
      preview: buildTradePreview({
        side: "buy",
        asset: metal === "gold" ? "GOLD" : "SILVER",
        assetName: METAL_META[metal].label,
        quantity: oz,
        price: pp,
        fee: 0,
        currency: "NZD",
        cashNzd: cash,
      }),
    });
    armReview();
  }

  async function commitAdd(review: { metal: MetalKey; ounces: number; price: number }) {
    if (adding || !claimCommit()) return;
    setAdding(true);
    console.log("[metals] Adding", review.metal, review.ounces, "oz @", review.price, "/oz");
    const res = await api.post("/api/metals", {
      metal: review.metal,
      ounces: review.ounces,
      purchase_price_per_oz: review.price,
      confirm: true,
    });
    setAdding(false);
    releaseCommit();
    if (res.ok) {
      const cost = review.ounces * review.price;
      toast.success(
        `Bought ${review.ounces} oz ${METAL_META[review.metal].label} · ${formatMoney(cost, "NZD")} debited from cash`
      );
      setOunces("");
      setPrice("");
      setDeskReview(null);
      bumpHoldingsGeneration();
      load();
      onChanged?.();
    } else if (res.status !== 401) {
      console.error("[metals] Add failed:", res.error);
      toast.error(typeof res.error === "string" ? res.error : "Could not add your metal holding.");
    } else {
      toast.error("Your session needs a refresh before this buy can be saved.");
    }
  }

  async function openSellReview(h: MetalHolding) {
    if (!beginReviewGuard() || adding || sellingId) return;
    const spotPerOz = spotFor(h.metal);
    const px = spotPerOz > 0 ? spotPerOz : 0;
    if (!(px > 0)) return toast.error(METAL_SPOT_DOWN);
    submittingRef.current = true;
    const cash = await readCashNzd();
    if (cash === null) {
      submittingRef.current = false;
      toast.error("Could not confirm this account's cash. Refresh and try again.");
      return;
    }
    setConfirmId(h._id);
    setDeskReview({
      side: "sell",
      id: h._id,
      preview: buildTradePreview({
        side: "sell",
        asset: h.metal === "gold" ? "GOLD" : "SILVER",
        assetName: METAL_META[h.metal].label,
        quantity: h.ounces,
        price: px,
        fee: 0,
        currency: "NZD",
        cashNzd: cash,
      }),
    });
    armReview();
  }

  // Selling at spot credits cash, books realized P&L and logs it in the ledger.
  async function handleSell(id: string) {
    if (sellingId || !claimCommit()) return;
    setSellingId(id);
    const res = await api.delete<{ cashBalance: number; realizedNZD: number; proceeds: number }>(
      `/api/metals/${id}?confirm=true`,
      { confirm: true }
    );
    releaseCommit();
    setSellingId(null);
    if (res.ok && res.data) {
      const { proceeds, realizedNZD } = res.data;
      toast.success(
        `Sold at spot · ${formatMoney(proceeds, "NZD")} added to cash` +
          (typeof realizedNZD === "number"
            ? ` · ${realizedNZD >= 0 ? "+" : ""}${formatMoney(realizedNZD, "NZD")} realized`
            : "")
      );
      setMetals((prev) => prev.filter((m) => m._id !== id));
      setDeskReview(null);
      setConfirmId(null);
      bumpHoldingsGeneration();
      onChanged?.(); // refresh cash balance + the Transaction Center ledger
    } else if (res.status !== 401) {
      console.error("[metals] Sell failed:", res.error);
      toast.error(typeof res.error === "string" ? res.error : "Could not sell holding.");
    } else {
      toast.error("Your session needs a refresh before this sell can be saved.");
    }
  }

  /* ---------------------------- Spot + holdings --------------------------- */
  if (!entitled) {
    const gold = effectiveSpot?.gold;
    const silver = effectiveSpot?.silver;
    const held = heldMetalRows(ledgerRows, { gold: spotFor("gold"), silver: spotFor("silver") });
    return (
      <div className="rounded-3xl border border-border/70 bg-card/50 p-6 sm:p-8">
        <h2 className="font-display text-xl font-bold">Gold and silver spot prices</h2>
        <p className="mt-2 max-w-xl text-sm text-muted-foreground">
          Gold and silver spot prices are on this page. Record ounces from the transaction panel. The ledger is the book.
          {metalUpdatedPhrase(spot?.quotedAt) ? ` ${metalUpdatedPhrase(spot?.quotedAt)}.` : gold || loading ? "" : " Spot prices failed to load."}
        </p>
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <div className="rounded-2xl border border-[var(--gold)]/40 bg-[var(--gold)]/10 p-4">
            <p className="text-sm font-semibold text-[var(--gold)]">Gold</p>
            <p className="mt-2 font-display text-2xl font-bold" title={shownMetalSpot(spotLive, gold?.nzdPerOz).reason || undefined}>
              {loading && !gold ? "Loading…" : shownMetalSpot(spotLive, gold?.nzdPerOz).text}
              <span className="ml-1 text-sm font-medium text-muted-foreground">/oz</span>
              {shownMetalSpot(spotLive, gold?.nzdPerOz).reason ? (
                <span className="mt-1 block text-xs font-normal text-muted-foreground">{shownMetalSpot(spotLive, gold?.nzdPerOz).reason}</span>
              ) : null}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-400/40 bg-slate-400/10 p-4">
            <p className="text-sm font-semibold text-slate-300">Silver</p>
            <p className="mt-2 font-display text-2xl font-bold" title={shownMetalSpot(spotLive, silver?.nzdPerOz).reason || undefined}>
              {loading && !silver ? "Loading…" : shownMetalSpot(spotLive, silver?.nzdPerOz).text}
              <span className="ml-1 text-sm font-medium text-muted-foreground">/oz</span>
              {shownMetalSpot(spotLive, silver?.nzdPerOz).reason ? (
                <span className="mt-1 block text-xs font-normal text-muted-foreground">{shownMetalSpot(spotLive, silver?.nzdPerOz).reason}</span>
              ) : null}
            </p>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button
            type="button"
            className="font-semibold"
            onClick={() =>
              openRecordTransaction({
                mode: "buy",
                preferredAssetType: "metal",
                seed: {
                  ticker: "GOLD",
                  name: "Gold",
                  assetType: "metal",
                  ...(spotLive && gold?.nzdPerOz ? { price: gold.nzdPerOz } : {}),
                },
              })
            }
          >
            <Plus className="mr-2 size-4" /> Record gold
          </Button>
          <Button
            type="button"
            variant="outline"
            className="font-semibold"
            onClick={() =>
              openRecordTransaction({
                mode: "buy",
                preferredAssetType: "metal",
                seed: {
                  ticker: "SILVER",
                  name: "Silver",
                  assetType: "metal",
                  ...(spotLive && silver?.nzdPerOz ? { price: silver.nzdPerOz } : {}),
                },
              })
            }
          >
            <Plus className="mr-2 size-4" /> Record silver
          </Button>
        </div>
        {held.length > 0 ? (
          <div className="mt-5 overflow-x-auto" {...scrollRegionProps("Metals prices")}>
            <table className="w-full text-sm">
              <caption className="sr-only">Bullion holdings</caption>
              <thead>
                <tr className="border-b border-border/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="py-2 pr-3 font-medium">Metal</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Quantity</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Price per oz</th>
                  <th scope="col" className="py-2 pl-3 text-right font-medium">NZD value</th>
                </tr>
              </thead>
              <tbody>
                {held.map((row) => {
                  const shown = shownMetalSpot(spotLive, effectiveSpot?.[row.metal]?.nzdPerOz);
                  return (
                  <tr key={row.metal} className="border-b border-border/40 last:border-0">
                    <td className="py-3 pr-3 font-semibold">{METAL_META[row.metal].label}</td>
                    <td className="tnum px-3 py-3 text-right">
                      Held: {row.ounces.toLocaleString("en-NZ", { maximumFractionDigits: 4 })} oz
                    </td>
                    <td className="tnum px-3 py-3 text-right" title={shown.reason || undefined}>
                      {shown.live ? formatMoney(row.pricePerOz, "NZD") : "—"}
                      {shown.live ? null : <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{METAL_SPOT_DOWN}</span>}
                    </td>
                    <td className="tnum py-3 pl-3 text-right font-medium" title={shown.reason || undefined}>
                      {shown.live ? formatNzd(row.valueNzd) : "—"}
                      {shown.live ? null : <span className="sr-only"> {METAL_SPOT_DOWN}</span>}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    );
  }

  /* ------------------------------- Entitled ------------------------------- */
  return (
    <div className="rounded-3xl border border-border/70 bg-card/50">
      {/* Title above Smitty; Smitty centered between open gold/silver windows */}
      <div className="relative border-b border-border/60 px-4 pt-5 sm:px-6">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1" />
          <div className="min-w-0 text-center">
            <p className="text-sm text-muted-foreground">
              Spot is shown in NZ dollars per ounce. Record gold or silver in the transaction panel so the ledger stays the book.
            </p>
            <p className="mt-2 text-xs text-muted-foreground">
              Spot and holdings only. Smitty does not run a report.
              {metalUpdatedPhrase(spot?.quotedAt) ? ` ${metalUpdatedPhrase(spot?.quotedAt)}.` : ""}
            </p>
          </div>
          <div className="flex min-w-0 flex-1 justify-end">
            <Button variant="outline" size="sm" onClick={() => void refreshSpot()} disabled={loading}>
              {loading ? <Loader2 className="mr-2 size-4 animate-spin" /> : <RefreshCw className="mr-2 size-4" />}
              Refresh spot
            </Button>
          </div>
        </div>

        <div className="relative mx-auto mt-2 max-w-4xl pb-4">
          {/* Raised spot cards — open toward the center where Smitty stands */}
          <div className="grid grid-cols-1 items-stretch gap-4 pt-28 sm:grid-cols-2 sm:gap-0 sm:pt-32">
            {/* GOLD — open on the right (center) edge */}
            {(() => {
              const m = "gold" as MetalKey;
              const meta = METAL_META[m];
              const Icon = meta.icon;
              const s = spot?.[m];
              return (
                <div
                  key={m}
                  className={cn(
                    "relative z-10 min-h-[150px] overflow-visible border p-4 sm:-mt-6",
                    meta.ring,
                    "rounded-2xl sm:rounded-r-none sm:border-r-0 sm:pr-10",
                  )}
                >
                  <div className="relative z-10 flex max-w-[58%] flex-col">
                    <div className="flex flex-wrap items-center gap-2">
                      <Icon className={cn("size-5", meta.color)} />
                      <span className="font-display text-base font-bold">{meta.label} spot</span>
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-wide",
                          spot?.live ? "bg-emerald-500/15 text-gain" : "bg-muted text-muted-foreground",
                        )}
                        title={spotLive ? "Spot price" : METAL_SPOT_DOWN}
                      >
                        {spotLive ? "Spot" : "—"}
                      </span>
                    </div>
                    <p className="tnum mt-3 font-display text-2xl font-bold" title={shownMetalSpot(spotLive, s?.nzdPerOz).reason || undefined}>
                      {shownMetalSpot(spotLive, s?.nzdPerOz).text}
                      <span className="ml-1 text-sm font-medium text-muted-foreground">/oz</span>
                    </p>
                    <p className="tnum mt-0.5 text-xs text-muted-foreground">
                      {shownMetalSpot(spotLive, s?.nzdPerOz).live && s
                        ? `${formatMoney(s.usdPerOz, "USD")}/oz global spot`
                        : shownMetalSpot(spotLive, s?.nzdPerOz).reason || "Loading spot…"}
                    </p>
                  </div>
                  {/* Messy gold pile spilling toward the open center */}
                  <div className="pointer-events-none absolute -bottom-2 -right-2 z-0 h-32 w-36 rotate-6 sm:-right-4 sm:h-40 sm:w-44">
                    <Image
                      src="/brand/gold-bricks-messy.png"
                      alt=""
                      fill
                      className="object-contain object-bottom drop-shadow-md"
                      sizes="176px"
                    />
                  </div>
                </div>
              );
            })()}

            {/* SILVER — open on the left (center) edge; bricks left, text right */}
            {(() => {
              const m = "silver" as MetalKey;
              const meta = METAL_META[m];
              const Icon = meta.icon;
              const s = spot?.[m];
              return (
                <div
                  key={m}
                  className={cn(
                    "relative z-10 min-h-[150px] overflow-visible border p-4 sm:-mt-6",
                    meta.ring,
                    "rounded-2xl sm:rounded-l-none sm:border-l-0 sm:pl-10",
                  )}
                >
                  {/* Messy silver pile on the open (left/center) side */}
                  <div className="pointer-events-none absolute -bottom-2 -left-2 z-0 h-32 w-36 -rotate-6 sm:-left-4 sm:h-40 sm:w-44">
                    <Image
                      src="/brand/silver-bricks-messy.png"
                      alt=""
                      fill
                      className="object-contain object-bottom drop-shadow-md"
                      sizes="176px"
                    />
                  </div>
                  <div className="relative z-10 ml-auto flex max-w-[58%] flex-col text-right">
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <span
                        className={cn(
                          "rounded-full px-2 py-0.5 text-[0.6rem] font-bold uppercase tracking-wide",
                          spot?.live ? "bg-emerald-500/15 text-gain" : "bg-muted text-muted-foreground",
                        )}
                        title={spotLive ? "Spot price" : METAL_SPOT_DOWN}
                      >
                        {spotLive ? "Spot" : "—"}
                      </span>
                      <span className="font-display text-base font-bold">{meta.label} spot</span>
                      <Icon className={cn("size-5", meta.color)} />
                    </div>
                    <p className="tnum mt-3 font-display text-2xl font-bold" title={shownMetalSpot(spotLive, s?.nzdPerOz).reason || undefined}>
                      {shownMetalSpot(spotLive, s?.nzdPerOz).text}
                      <span className="ml-1 text-sm font-medium text-muted-foreground">/oz</span>
                    </p>
                    <p className="tnum mt-0.5 text-xs text-muted-foreground">
                      {shownMetalSpot(spotLive, s?.nzdPerOz).live && s
                        ? `${formatMoney(s.usdPerOz, "USD")}/oz global spot`
                        : shownMetalSpot(spotLive, s?.nzdPerOz).reason || "Loading spot…"}
                    </p>
                  </div>
                </div>
              );
            })()}
          </div>

          {/* Smitty layered over the top/center of both open windows */}
          <div className="pointer-events-none absolute left-1/2 top-0 z-20 w-36 -translate-x-1/2 sm:w-44">
            <div className="relative mx-auto aspect-square w-full">
              <Image
                src="/brand/bot-smitty-dashboard.png"
                alt="Smitty throwing gold and silver bricks into the spot windows"
                fill
                className="object-contain object-bottom drop-shadow-lg"
                sizes="176px"
                priority={false}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="p-6">

        <div className="mt-6 flex flex-wrap gap-2">
          <Button
            type="button"
            className="font-semibold"
            onClick={() =>
              openRecordTransaction({
                mode: "buy",
                preferredAssetType: "metal",
                seed: { ticker: "GOLD", name: "Gold", assetType: "metal", price: spotFor("gold") || undefined },
              })
            }
          >
            <Plus className="mr-2 size-4" /> Record gold
          </Button>
          <Button
            type="button"
            variant="outline"
            className="font-semibold"
            onClick={() =>
              openRecordTransaction({
                mode: "buy",
                preferredAssetType: "metal",
                seed: { ticker: "SILVER", name: "Silver", assetType: "metal", price: spotFor("silver") || undefined },
              })
            }
          >
            <Plus className="mr-2 size-4" /> Record silver
          </Button>
        </div>
        <p className="mt-2 px-1 text-[0.7rem] text-muted-foreground">
          Buys and sells are recorded in the transaction panel, including the paper fee, and written to the ledger.
        </p>
        {heldMetalRows(ledgerRows, { gold: spotFor("gold"), silver: spotFor("silver") }).length > 0 ? (
          <ul className="mt-4 space-y-1 text-sm">
            {heldMetalRows(ledgerRows, { gold: spotFor("gold"), silver: spotFor("silver") }).map((row) => {
              const spotShown = shownMetalSpot(spotLive, spotFor(row.metal));
              return (
                <li key={row.metal}>
                  Held: {row.ounces.toLocaleString("en-NZ", { maximumFractionDigits: 4 })} oz {METAL_META[row.metal].label}
                  {spotShown.live ? (
                    <>
                      {" "}
                      at {spotShown.text} per oz ({formatNzd(row.valueNzd)})
                    </>
                  ) : (
                    <>
                      {" "}
                      · — <span className="text-muted-foreground">{spotShown.reason}</span>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}

        {/* Holdings table */}
        {(loading || !ledgerReady) && metals.length === 0 && ledgerRows.length === 0 ? (
          <div className="mt-6 space-y-3">
            {[...Array(2)].map((_, i) => (
              <div key={i} className="h-12 animate-pulse rounded-lg bg-muted/40" />
            ))}
          </div>
        ) : metals.length === 0 && ledgerRows.length === 0 ? (
          <div className="mt-6 flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/60 px-6 py-10 text-center">
            <span className="grid size-12 place-items-center rounded-2xl bg-[var(--gold)]/10 text-[var(--gold)]">
              <Coins className="size-6" />
            </span>
            <p className="mt-3 font-medium">No metals tracked yet</p>
            <p className="mt-1 max-w-xs text-sm text-muted-foreground">
              Add how many ounces of gold or silver you own and what you paid. Value uses spot when the feed returns a price.
            </p>
          </div>
        ) : (
          <div className="mt-6 overflow-x-auto" {...scrollRegionProps("Metals holdings")}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th scope="col" className="py-3 pr-3 font-medium">Metal</th>
                  <th scope="col" className="px-3 py-3 text-right font-medium">Ounces</th>
                  <th scope="col" className="px-3 py-3 text-right font-medium">Cost / oz</th>
                  <th scope="col" className="px-3 py-3 text-right font-medium">Spot / oz</th>
                  <th scope="col" className="px-3 py-3 text-right font-medium">Value today</th>
                  <th scope="col" className="px-3 py-3 text-right font-medium">Gain/Loss</th>
                  <th scope="col" className="py-3 pl-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {ledgerRows.map((lot) => {
                  const meta = METAL_META[lot.metal];
                  const Icon = meta.icon;
                  const spotPerOz = spotFor(lot.metal);
                  const spotShown = shownMetalSpot(spotLive, spotPerOz);
                  const paid = lot.purchasePerOz;
                  const mark = spotShown.live ? spotPerOz : 0;
                  const fresh = freshQuotedFill(paid, mark, lot.purchaseDate);
                  const cost = roundMoney(lot.ounces * paid);
                  const value = fresh ? cost : roundMoney(lot.marketValueNZD);
                  const gain = fresh ? 0 : roundMoney(value - cost);
                  const gainPct = cost > 0 ? (gain / cost) * 100 : 0;
                  const up = gain > 0;
                  return (
                    <tr key={lot.id} className="border-b border-border/40 last:border-0 hover:bg-background/40">
                      <td className="py-3.5 pr-3">
                        <div className="flex items-center gap-2.5">
                          <span className={cn("grid size-8 place-items-center rounded-lg", meta.ring)}>
                            <Icon className={cn("size-4", meta.color)} />
                          </span>
                          <span className="font-semibold">{meta.label}</span>
                          <span className="text-[0.65rem] uppercase tracking-wide text-muted-foreground">Ledger</span>
                        </div>
                      </td>
                      <td className="tnum px-3 py-3.5 text-right text-muted-foreground">
                        {lot.ounces.toLocaleString("en-NZ", { maximumFractionDigits: 4 })}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right text-muted-foreground">
                        {formatMoney(lot.purchasePerOz, "NZD")}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right" title={spotShown.reason || undefined}>
                        {spotShown.text}
                        {spotShown.reason ? <span className="sr-only"> {spotShown.reason}</span> : null}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right font-medium" title={spotShown.live ? undefined : METAL_SPOT_DOWN}>
                        {spotShown.live ? formatNzd(value) : "—"}
                        {spotShown.live ? null : <span className="sr-only"> {METAL_SPOT_DOWN}</span>}
                      </td>
                      <td className="px-3 py-3.5 text-right" title={spotShown.live ? undefined : METAL_SPOT_DOWN}>
                        {spotShown.live ? (
                          <>
                            <span className={cn("tnum font-medium", up ? "text-gain" : gain < 0 ? "text-rose-600" : "text-muted-foreground")}>
                              {formatSignedMoney(gain)}
                            </span>
                            <span className={cn("tnum block text-xs", up ? "text-gain/80" : gain < 0 ? "text-rose-600/80" : "text-muted-foreground")}>
                              {formatSignedPercent(gainPct)}
                            </span>
                          </>
                        ) : (
                          <>
                            —
                            <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{METAL_SPOT_DOWN}</span>
                          </>
                        )}
                      </td>
                      <td className="py-3.5 pl-3 text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            openRecordTransaction({
                              mode: "sell",
                              preferredAssetType: "metal",
                              seed: {
                                ticker: lot.metal === "silver" ? "SILVER" : "GOLD",
                                name: meta.label,
                                assetType: "metal",
                                ...(spotPerOz > 0 ? { price: spotPerOz } : {}),
                              },
                            })
                          }
                        >
                          Sell
                        </Button>
                      </td>
                    </tr>
                  );
                })}
                {metals.map((h) => {
                  const meta = METAL_META[h.metal];
                  const Icon = meta.icon;
                  const spotPerOz = spotFor(h.metal);
                  const spotShown = shownMetalSpot(spotLive, spotPerOz);
                  const paid = h.purchase_price_per_oz;
                  const cost = roundMoney(h.ounces * paid);
                  const value = spotShown.live ? roundMoney(h.ounces * spotPerOz) : 0;
                  const gain = spotShown.live ? roundMoney(value - cost) : 0;
                  const gainPct = cost > 0 && spotShown.live ? (gain / cost) * 100 : 0;
                  const up = gain > 0;
                  const reviewing = deskReview?.side === "sell" && deskReview.id === h._id;
                  return (
                    <Fragment key={h._id}>
                    <tr className="border-b border-border/40 last:border-0 hover:bg-background/40">
                      <td className="py-3.5 pr-3">
                        <div className="flex items-center gap-2.5">
                          <span className={cn("grid size-8 place-items-center rounded-lg", meta.ring)}>
                            <Icon className={cn("size-4", meta.color)} />
                          </span>
                          <span className="font-semibold">{meta.label}</span>
                        </div>
                      </td>
                      <td className="tnum px-3 py-3.5 text-right text-muted-foreground">
                        {h.ounces.toLocaleString("en-NZ", { maximumFractionDigits: 4 })}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right text-muted-foreground">
                        {formatMoney(h.purchase_price_per_oz, "NZD")}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right" title={spotShown.reason || undefined}>
                        {spotShown.text}
                        {spotShown.reason ? (
                          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{spotShown.reason}</span>
                        ) : null}
                      </td>
                      <td className="tnum px-3 py-3.5 text-right font-medium" title={spotShown.live ? undefined : METAL_SPOT_DOWN}>
                        {spotShown.live ? formatNzd(value) : "—"}
                        {spotShown.live ? null : (
                          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{METAL_SPOT_DOWN}</span>
                        )}
                      </td>
                      <td className="px-3 py-3.5 text-right" title={spotShown.live ? undefined : METAL_SPOT_DOWN}>
                        {spotShown.live ? (
                          <>
                            <span className={cn("tnum font-medium", up ? "text-gain" : gain < 0 ? "text-rose-600" : "text-muted-foreground")}>
                              {formatSignedMoney(gain)}
                            </span>
                            <span className={cn("tnum block text-xs", up ? "text-gain/80" : gain < 0 ? "text-rose-600/80" : "text-muted-foreground")}>
                              {formatSignedPercent(gainPct)}
                            </span>
                          </>
                        ) : (
                          <>
                            —
                            <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{METAL_SPOT_DOWN}</span>
                          </>
                        )}
                      </td>
                      <td className="py-3.5 pl-3 text-right">
                        {confirmId === h._id && deskReview?.side === "sell" && deskReview.id === h._id ? (
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleSell(h._id)}
                              disabled={sellingId === h._id || !confirmReady}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2 py-1 text-xs font-semibold text-gain transition-colors hover:bg-emerald-500/25 disabled:opacity-50"
                              aria-label={`Confirm sell ${meta.label}`}
                            >
                              {sellingId === h._id ? (
                                <Loader2 className="size-3.5 animate-spin" />
                              ) : (
                                <Check className="size-3.5" />
                              )}
                              Confirm sell
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                disarmReview();
                                setConfirmId(null);
                                setDeskReview(null);
                              }}
                              disabled={sellingId === h._id}
                              className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted"
                              aria-label="Back"
                            >
                              <X className="size-3.5" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              openRecordTransaction({
                                mode: "sell",
                                preferredAssetType: "metal",
                                seed: {
                                  ticker: h.metal === "silver" ? "SILVER" : "GOLD",
                                  name: meta.label,
                                  assetType: "metal",
                                  ...(spotPerOz > 0 ? { price: spotPerOz } : {}),
                                  metalSourceId: h._id,
                                },
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg border border-border/60 px-2.5 py-1 text-xs font-semibold text-muted-foreground transition-colors hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600"
                            aria-label={`Sell ${meta.label}`}
                          >
                            <Minus className="size-3.5" /> Sell
                          </button>
                        )}
                      </td>
                    </tr>
                    {reviewing ? (
                      <tr className="border-b border-border/40">
                        <td colSpan={7} className="px-1 pb-3">
                          <TradeReview preview={deskReview.preview} />
                        </td>
                      </tr>
                    ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
              {(metals.length > 0 || ledgerRows.length > 0) && (
                <tfoot>
                  <tr className="border-t border-border/60 font-medium">
                    <td className="py-3.5 pr-3" colSpan={4}>
                      <span className="flex items-center gap-1.5 text-muted-foreground">
                        <BadgeCheck className="size-4 text-[var(--gold)]" /> Metals total
                      </span>
                    </td>
                    <td className="tnum px-3 py-3.5 text-right font-display text-base font-bold" title={totals.value != null ? undefined : METAL_SPOT_DOWN}>
                      {totals.value != null ? formatMoney(totals.value, "NZD") : "—"}
                      {totals.value != null ? null : <span className="sr-only"> {METAL_SPOT_DOWN}</span>}
                    </td>
                    <td className="px-3 py-3.5 text-right" title={totals.gain != null ? undefined : METAL_SPOT_DOWN}>
                      {totals.gain != null ? (
                        <span className={cn("tnum font-bold", totals.gain >= 0 ? "text-gain" : "text-rose-600")}>
                          {totals.gain >= 0 ? (
                            <TrendingUp className="mr-1 inline size-3.5" />
                          ) : (
                            <TrendingDown className="mr-1 inline size-3.5" />
                          )}
                          {totals.gain >= 0 ? "+" : ""}{formatMoney(totals.gain, "NZD")}
                        </span>
                      ) : (
                        <span>
                          —
                          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{METAL_SPOT_DOWN}</span>
                        </span>
                      )}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}

        <p className="mt-4 text-[0.7rem] text-muted-foreground">
          Spot prices reflect the current-day global gold (XAU) &amp; silver (XAG) benchmark,
          converted to NZD. Enter your purchase price per ounce in NZD.
        </p>
      </div>
    </div>
  );
}

export default PreciousMetals;
