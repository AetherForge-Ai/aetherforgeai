import { Suspense } from "react";
import { MARKETS_SSR_DEADLINE_MS, withDeadline } from "@/lib/ticker-serve";
import { MarketsAccountPending } from "@/components/markets/MarketsAccountPending";
import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/session";
import { AppShell } from "@/components/AppShell";
import { MarketsIndexPending } from "@/components/dashboard/MarketsIndexPending";
import { MarketsPageContent } from "@/components/dashboard/MarketsPageContent";
import { parseMarketsTab } from "@/lib/market-detail-routes";
import { cryptoFirstPaintIndex, cryptoTabRowCount } from "@/lib/crypto-official-list";
import { ensureCryptoTab, loadPublicMarketIndex } from "@/lib/public-market-index";
import type { PublicMarketIndex } from "@/lib/public-market-types";
import { publicPageMetadata } from "@/lib/reviewed-book";
import { snapshotMetaOther } from "@/lib/crypto-snapshot";
import { dexscreenerPublicDisplay, dexPoweredByLine } from "@/lib/dexscreener-display";
import { cryptoFxAfterIndex, cryptoFxSeed, type CryptoFxSeed } from "@/lib/crypto-fx-line";
import { getFxLastOkSnapshot } from "@/lib/fx";

export const dynamic = "force-dynamic";

/** b60: budget for the snapshot meta tags. */
const MARKETS_META_SNAPSHOT_MS = 400;

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}): Promise<Metadata> {
  const meta = await marketsMetadata(searchParams);
  // b30 H-1: x-af-snapshot-at / x-af-snapshot-version as meta tags.
  // b60 TT P3 (/markets TTFB 3.94 s): the snapshot read for these meta tags was unbounded and held the
  // head. It now has a 400 ms budget; when slower, the page ships without the two meta tags.
  const other = await withDeadline(snapshotMetaOther().catch(() => ({})), MARKETS_META_SNAPSHOT_MS, {} as Record<string, string>);
  return { ...meta, other: { ...(meta.other ?? {}), ...other } };
}

async function marketsMetadata(searchParams: Promise<{ tab?: string }>): Promise<Metadata> {
  const tab = parseMarketsTab((await searchParams).tab);
  if (tab === "CRYPTO") {
    return publicPageMetadata("/markets?tab=crypto", {
      title: "Crypto markets · AetherForge AI",
      description: "Coins by market cap from the price feed that answered, with the chain or platform when that feed sent one. The page states the count it returned. Paper research, not a broker.",
    });
  }
  if (tab === "DEX") {
    return publicPageMetadata("/markets?tab=dex", {
      title: "DEX markets · AetherForge AI",
      description: dexscreenerPublicDisplay()
        ? "DEX tokens by 24-hour volume from GeckoTerminal and DexScreener, with chain and DEX. The page states the count it returned. Paper research, not a broker."
        : "DEX tokens by 24-hour volume from GeckoTerminal, with chain and DEX. The page states the count it returned. Paper research, not a broker.",
    });
  }
  return publicPageMetadata("/markets", {
    title: "Markets · AetherForge AI",
    description: "NZX, ASX, Dow Jones, NASDAQ and NYSE prices on AetherForge. Counts say how many names are shown. Paper research, not a broker.",
  });
}

/**
 * /markets — the full-page "Stock Markets" browser (linked prominently from the
 * sidebar nav). Shows every live ticker across NZX · ASX · Dow Jones · NASDAQ.
 * Logged-out visitors get a read-only preview; members can buy in one click.
 */
const SESSION_PENDING = "session-pending" as const;

function MarketsTimeout() {
  return (
    <div className="mx-auto max-w-3xl p-6">
      <h1 className="text-xl font-semibold">Markets</h1>
      <p className="mt-2 text-sm opacity-80">Prices are taking longer than usual to load. Refresh the page in a few seconds.</p>
    </div>
  );
}

/**
 * The shell (and its tape) is the first byte. The index, session and crypto fill keep their
 * deadlines inside this child, so a cold build does not hold the document open.
 */
async function MarketsReady({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  // b37 REG-1: /markets once gave no first byte for 30 s. The session lookup and the index build run in
  // parallel, each with a hard deadline; a slow session read renders the public view instead of hanging.
  // CRYPTO-FX-1: the crypto NZ$ line uses the same Last OK snapshot as the home FX line.
  // The read runs beside the index. After the index, the body waits only the short tail.
  const tabPromise = searchParams.then((p) => parseMarketsTab(p.tab));
  const fxPromise: Promise<CryptoFxSeed | undefined> = tabPromise.then((next) =>
    next === "CRYPTO"
      ? getFxLastOkSnapshot().then((snap) => cryptoFxSeed(snap)).catch(() => undefined)
      : Promise.resolve(undefined),
  );
  const [user, tab, built] = await Promise.all([
    withDeadline<Awaited<ReturnType<typeof getCurrentUser>> | typeof SESSION_PENDING>(getCurrentUser(), MARKETS_SSR_DEADLINE_MS, SESSION_PENDING),
    tabPromise,
    withDeadline(loadPublicMarketIndex(), MARKETS_SSR_DEADLINE_MS + 3_000, null),
  ]);
  // b38 (Chief ruling 4): a slow session is never shown as signed out.
  if (user === SESSION_PENDING) return <MarketsAccountPending />;
  // b40 H-1 (a): never an empty crypto board while a snapshot exists.
  // b54 REG-1: the snapshot fill is bounded too, so the first byte stays under 2 s.
  const bounded = built ? await withDeadline(ensureCryptoTab(built), 400, built) : null;
  // Crypto tab only: a timed-out build with no rows must not paint an empty body.
  // The second read is capped at 1.5 s (the 400 ms bound plus this stays under 2 s).
  // On that deadline the bounded index is what renders. Other tabs keep the 400 ms bound.
  const CRYPTO_SNAPSHOT_PAINT_MS = 1_500;
  const index =
    tab === "CRYPTO" && cryptoTabRowCount(bounded) === 0
      ? cryptoFirstPaintIndex(
          bounded,
          await withDeadline<PublicMarketIndex | null>(
            ensureCryptoTab(built ?? { tabs: [], priceRowCount: 0 }),
            CRYPTO_SNAPSHOT_PAINT_MS,
            bounded,
          ),
        )
      : bounded;
  if (!index) return <MarketsTimeout />;
  // The index build itself timed out and the snapshot had no rows: same timeout as before.
  if (tab === "CRYPTO" && !bounded && cryptoTabRowCount(index) === 0) return <MarketsTimeout />;

  const initialFx = await cryptoFxAfterIndex(fxPromise, tab === "CRYPTO");

  if (!user) {
    return <MarketsPageContent preview initialTab={tab} index={index} dexCredit={dexPoweredByLine()} initialFx={initialFx} />;
  }

  return (
    <MarketsPageContent userId={user.id} initialTab={tab} index={index} dexCredit={dexPoweredByLine()} initialFx={initialFx} />
  );
}

export default function MarketsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  return (
    <AppShell tone="dark" guest user={{ name: "Guest", email: "Sign in to activate your account" }}>
      <Suspense fallback={<MarketsIndexPending />}>
        <MarketsReady searchParams={searchParams} />
      </Suspense>
    </AppShell>
  );
}
