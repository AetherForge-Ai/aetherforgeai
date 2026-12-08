"use client";

import { useEffect, useState } from "react";
import { MarketsExplorer } from "@/components/dashboard/MarketsExplorer";
import { PublicMarketTables } from "@/components/markets/PublicMarketTables";
import { bindActiveAccount } from "@/lib/account-identity";
import type { CryptoFxSeed } from "@/lib/crypto-fx-line";
import type { MarketsTab } from "@/lib/market-detail-routes";
import type { PublicMarketIndex } from "@/lib/public-market-types";
import { LineChart, Globe } from "lucide-react";
import { pageTitle } from "@/lib/page-title";

function marketsHeading(tab: MarketsTab): { title: string; lede: string } {
  if (tab === "CRYPTO") {
    return {
      title: "Crypto markets",
      lede: "Coins by market cap, in USD. The line under the search is how many this list returned, up to 400.",
    };
  }
  if (tab === "DEX") {
    return {
      title: "DEX markets",
      lede: "DEX tokens by 24-hour volume. The line under the search is how many this list returned, up to 400. Each row shows the chain and the DEX.",
    };
  }
  return {
    title: "Markets",
    lede: "NZX, ASX, Dow Jones, NASDAQ and NYSE, plus crypto. Each stock board says how many names are shown against the listing count. Prices are delayed. A saved print shows its time.",
  };
}

/**
 * Full-page markets view. Share Buy stays off. Members add crypto to the paper
 * book; guests follow the same button to sign-up.
 */
export function MarketsPageContent({
  preview = false,
  userId = null,
  initialTab = null,
  index = null,
  dexCredit = "Powered by GeckoTerminal",
  initialFx,
}: {
  preview?: boolean;
  userId?: string | null;
  /** /markets?tab= so Back from a detail page reopens the same board. */
  initialTab?: MarketsTab | null;
  /** Server-rendered first page of each tab. */
  index?: PublicMarketIndex | null;
  /** Passed through from the server page so a display flag is not baked into this file. */
  dexCredit?: string;
  /** Last OK NZ$ rate for the crypto tab. Null means checked and unavailable. */
  initialFx?: CryptoFxSeed;
}) {
  // Bind before BuyDialog's effect. This page sits outside AccountOwnerGuard,
  // so an unbound shell made the cash request start with userId null and the
  // apply-gate discarded the logged-in balance.
  bindActiveAccount(!preview && userId ? userId : null);
  const [tab, setTab] = useState<MarketsTab>(initialTab ?? "NZX");

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const heading = marketsHeading(tab);
    document.title = pageTitle(heading.title);
  }, [tab]);

  const heading = marketsHeading(tab);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      {/* Page header */}
      <div className="flex flex-wrap items-center gap-4">
        <span className="grid size-12 shrink-0 place-items-center rounded-2xl bg-primary/15 text-primary">
          <LineChart className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="font-display text-2xl font-bold">{heading.title}</h1>
          <p className="mt-0.5 text-sm text-muted-foreground">{heading.lede}</p>
          <a href="/markets/daily-prices" className="mt-1 inline-block text-sm font-semibold text-primary underline-offset-2 hover:underline">
            Daily prices
          </a>
        </div>
      </div>

      {/* Live browser */}
      <div className="mt-6 rounded-3xl border border-border/70 bg-card/50 p-4 sm:p-6">
        <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-muted-foreground">
          <Globe className="size-4 text-primary" /> Market snapshot
        </div>
        <MarketsExplorer
          active
          className="h-[70vh]"
          allowBuy={false}
          signedIn={!preview}
          initialTab={initialTab}
          syncTab
          onTabChange={setTab}
          index={index}
          dexCredit={dexCredit}
          initialFx={initialFx}
        />
      </div>

      {index ? <PublicMarketTables index={index} /> : null}

      {preview && (
        <p className="mt-4 text-center text-xs text-muted-foreground">
          You&apos;re viewing prices. Create a free account to record holdings.
        </p>
      )}
    </div>
  );
}
