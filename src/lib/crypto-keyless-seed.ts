/**
 * Keyless crypto and DEX list seed.
 *
 * A page read with an empty snapshot cannot wait for a cron job or a CoinGecko
 * key. This module asks the public list endpoints and keeps a price only when
 * it agrees with the other prints in the same read, or when it is the only
 * print. A 3× split is dropped. It is not averaged and not shown.
 * Swyftx and DexScreener stay out while their display flags are off.
 *
 * pull-check:v3-crypto-seed-2026-10-12
 */

import { coinGeckoEndpoint, MARKET_USER_AGENT } from "@/lib/coingecko-auth";
import {
  clearDexListDegraded,
  dexBackoffMs,
  dexEpoch,
  dexNegativeBlocked,
  dexNoteGiveUp,
  dexSingleFlight,
  markDexListDegraded,
  resetDexUpstreamForTests,
} from "@/lib/dex-fallback";
import { chainFromPaprikaCoin, platformLabel, snapshotBlockchain } from "@/lib/crypto-board";
import {
  dexDetailId,
  dexNetworkLabel,
  dexRowClearsFloor,
  parseMegafilterPage,
  type DexTokenRow,
} from "@/lib/crypto-dex";
import {
  COINGECKO_PAGE_SIZE,
  COINGECKO_PAGES,
  fillFromLastGood,
  readPageWithRetry,
  rememberFullList,
  resetLastGoodList,
  retryableStatus,
  type PageResult,
} from "@/lib/coingecko-pull";
import { MARKET_LIST_TARGET } from "@/lib/crypto-coverage";
import { canonicalCryptoId } from "@/lib/crypto-ids";
import { coinDisplayName } from "@/lib/crypto-names";
import { dedupeCoinsById, mergeCoinMarketStats, positiveMarketStat, renamedCoinSymbol, type CoinMarket } from "@/lib/crypto-market";
import { sourceLabel } from "@/lib/crypto-price-chain";
import { CRYPTO_SANITY_RATIO, isStablecoinTicker } from "@/lib/crypto-tape";
import { publicSourceAllowed } from "@/lib/swyftx-display";

export const KEYLESS_SEED_BUDGET_MS = 7_000;
export const YAHOO_BACKUP_FLOOR = 40;
const SOURCE_TIMEOUT_MS = 5_500;
const STABLE_BAND = 0.02;
const LIST_CAP = 400;

const SOURCE_ORDER = [
  "coingecko",
  "coinpaprika",
  "coincap",
  "binance",
  "kraken",
  "coinbase",
  "yahoo",
  "geckoterminal",
  "dexpaprika",
];

const CG_QUERY =
  "vs_currency=usd&order=market_cap_desc&per_page=250&sparkline=true&price_change_percentage=1h,24h,7d,30d";

const GT_ACCEPT = "application/json;version=20230302";
const GT_BASE = "https://api.geckoterminal.com/api/v2";
const PAPRIKA_TICKERS = "https://api.coinpaprika.com/v1/tickers?quotes=USD";
/** CoinCap v2's host does not resolve. v3 needs a key and is skipped without one. */
const COINCAP_ASSETS = "https://rest.coincap.io/v3/assets?limit=200";
const BINANCE_TICKERS = "https://data-api.binance.vision/api/v3/ticker/24hr";

const DEX_NETWORKS = ["ethereum", "solana", "base", "bsc"] as const;
const GT_NETWORKS = ["eth", "solana", "base", "bsc"] as const;

/**
 * Base-token labels for DexPaprika pools. That feed sends an address and a
 * pool price, not a symbol. Unknown addresses are skipped.
 */
const DEX_TOKEN_BOOK: Record<string, { symbol: string; name: string }> = {
  "ethereum:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": { symbol: "WETH", name: "Wrapped Ether" },
  "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { symbol: "USDC", name: "USD Coin" },
  "ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7": { symbol: "USDT", name: "Tether" },
  "ethereum:0x6b175474e89094c44da98b954eedeac495271d0f": { symbol: "DAI", name: "Dai" },
  "ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": { symbol: "WBTC", name: "Wrapped Bitcoin" },
  "ethereum:0x6982508145454ce325ddbe47a25d4ec3d2311933": { symbol: "PEPE", name: "Pepe" },
  "ethereum:0x514910771af9ca656af840dff83e8264ecf986ca": { symbol: "LINK", name: "Chainlink" },
  "ethereum:0x1f9840a85d5af5bf1d1762f925bdaddc4201f984": { symbol: "UNI", name: "Uniswap" },
  "ethereum:0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce": { symbol: "SHIB", name: "Shiba Inu" },
  "ethereum:0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9": { symbol: "AAVE", name: "Aave" },
  "ethereum:0x5a98fcbea516cf06857215779fd812ca3bef1b32": { symbol: "LDO", name: "Lido DAO" },
  "solana:So11111111111111111111111111111111111111112": { symbol: "SOL", name: "Solana" },
  "solana:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": { symbol: "USDC", name: "USD Coin" },
  "solana:Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": { symbol: "USDT", name: "Tether" },
  "base:0x4200000000000000000000000000000000000006": { symbol: "WETH", name: "Wrapped Ether" },
  "base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { symbol: "USDC", name: "USD Coin" },
  "bsc:0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c": { symbol: "WBNB", name: "Wrapped BNB" },
  "bsc:0x55d398326f99059ff775485246999027b3197955": { symbol: "USDT", name: "Tether" },
};

export type SeedFetch = (url: string, init?: RequestInit) => Promise<Response>;

let seedFetchOverride: SeedFetch | null = null;

export function installSeedFetch(fetcher: SeedFetch | null) {
  seedFetchOverride = fetcher;
}

export function resetSeedFetch() {
  seedFetchOverride = null;
  resetGeckoTerminalBackoffForTests();
  resetDexUpstreamForTests();
  seedAttempts.clear();
  lastSeedReport = [];
  resetLastGoodList();
}

/** Shown when CoinGecko refuses this runtime. The key is never included. */
export const COINGECKO_DATACENTRE_HINT = "refused this datacentre IP; Lukas can set COINGECKO_API_KEY";

export interface SeedSourceReport {
  source: string;
  status: number | null;
  rows: number;
  reason: string | null;
}

const seedAttempts = new Map<string, SeedSourceReport>();
let lastSeedReport: SeedSourceReport[] = [];

export function lastCryptoSeedReport(): SeedSourceReport[] {
  return lastSeedReport.map((row) => ({ ...row }));
}

/** One sentence for a failed keyless call. A 2xx status has no failure reason. */
export function seedFailureReason(source: string, status: number | null): string | null {
  if (status == null || (status >= 200 && status < 300)) return null;
  const blocked = status === 401 || status === 403 || status === 1020;
  const limited = status === 429 || status === 1015;
  if (source === "coingecko" && blocked) return COINGECKO_DATACENTRE_HINT;
  if (source === "coingecko" && limited) return "rate limited; Lukas can set COINGECKO_API_KEY";
  if (blocked) return `HTTP ${status}; refused this datacentre IP`;
  if (limited) return `HTTP ${status}; rate limited`;
  return `HTTP ${status}`;
}

function noteSeed(source: string, status: number | null, rows: number, reason: string | null) {
  seedAttempts.set(source, { source, status, rows, reason });
  lastSeedReport = [...seedAttempts.values()];
}

function seedRichEnough(coins: CoinMarket[]): boolean {
  if (coins.length < 100) return false;
  const priced = coins.filter(
    (coin) =>
      coin.price > 0 &&
      coin.marketCap > 0 &&
      (coin.source || "") !== "yahoo" &&
      (coin.source || "") !== "swyftx"
  );
  return priced.length >= 100;
}

function thrownSeedReason(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  return "request failed";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function sourceRank(source: string | undefined): number {
  const id = (source || "").toLowerCase();
  const index = SOURCE_ORDER.indexOf(id);
  return index === -1 ? SOURCE_ORDER.length : index;
}

function pricesAgree(a: number, b: number): boolean {
  if (!(a > 0) || !(b > 0)) return false;
  const span = a > b ? a / b : b / a;
  return span <= CRYPTO_SANITY_RATIO;
}

function pegOk(symbol: string, price: number): boolean {
  if (!isStablecoinTicker(symbol)) return true;
  return Math.abs(price - 1) <= STABLE_BAND;
}

function blankCoin(partial: Partial<CoinMarket> & Pick<CoinMarket, "id" | "symbol" | "name" | "price">): CoinMarket {
  const symbol = partial.symbol.toUpperCase();
  const id = partial.id || canonicalCryptoId(symbol);
  return {
    id,
    symbol,
    name: coinDisplayName(symbol, partial.name),
    image: partial.image || "",
    rank: partial.rank ?? 999999,
    price: partial.price,
    marketCap: partial.marketCap ?? 0,
    fdv: partial.fdv ?? null,
    fdvDerived: partial.fdvDerived === true,
    volume24h: partial.volume24h ?? 0,
    change1h: partial.change1h ?? null,
    change24h: partial.change24h ?? 0,
    change7d: partial.change7d ?? 0,
    high24h: partial.high24h ?? null,
    low24h: partial.low24h ?? null,
    circulatingSupply: partial.circulatingSupply ?? null,
    totalSupply: partial.totalSupply ?? null,
    maxSupply: partial.maxSupply ?? null,
    ath: partial.ath ?? null,
    athDate: partial.athDate ?? null,
    atl: partial.atl ?? null,
    atlDate: partial.atlDate ?? null,
    sparkline7d: partial.sparkline7d?.length ? partial.sparkline7d : [],
    blockchain: partial.blockchain || snapshotBlockchain(id, null, null),
    paprikaId: partial.paprikaId,
    quotedAt: partial.quotedAt ?? null,
    source: (partial.source || "coingecko").toLowerCase(),
    priceUnavailable: false,
    moves: partial.moves ?? null,
  };
}

/** One labelled sentence for the prices-as-at line. */
export function snapshotFeedLabel(sources: string[]): string {
  const labels: string[] = [];
  const ordered = [...sources].sort((a, b) => sourceRank(a) - sourceRank(b));
  for (const source of ordered) {
    const id = (source || "").trim().toLowerCase();
    if (!id || !publicSourceAllowed(id)) continue;
    // b58 P3 (TT): the list notice credits CoinPaprika too (the same name as /trust); elsewhere it stays unnamed.
    const label = id === "coinpaprika" ? "CoinPaprika" : sourceLabel(id);
    if (!label || labels.includes(label)) continue;
    labels.push(label);
  }
  if (!labels.length) return "";
  return labels.length === 1 ? `Source: ${labels[0]}.` : `Sources: ${labels.join(", ")}.`;
}

export function withFeedSource(age: string | null, sources: string[]): string | null {
  const feed = snapshotFeedLabel(sources);
  if (age && feed) return `${age} ${feed}`;
  return age || feed || null;
}

/**
 * Keep one print per symbol.
 * A single source is kept. Two sources that miss each other by more than
 * CRYPTO_SANITY_RATIO are both dropped. A larger cluster keeps its best source.
 */
export function mergeVerifiedSeedLists(lists: CoinMarket[][], limit = LIST_CAP): CoinMarket[] {
  const groups = new Map<string, CoinMarket[]>();
  for (const list of lists) {
    for (const coin of list || []) {
      if (!coin || !(coin.price > 0) || !Number.isFinite(coin.price)) continue;
      const symbol = renamedCoinSymbol(coin.symbol);
      if (!symbol) continue;
      const source = (coin.source || "coingecko").toLowerCase();
      if (!publicSourceAllowed(source)) continue;
      if (!pegOk(symbol, coin.price)) continue;
      const bucket = groups.get(symbol) || [];
      bucket.push({ ...coin, symbol, source });
      groups.set(symbol, bucket);
    }
  }

  const chosen: CoinMarket[] = [];
  for (const [symbol, quotes] of groups) {
    const pick = pickVerifiedQuote(quotes);
    if (!pick) continue;
    chosen.push(blankCoin({ ...pick, symbol, source: pick.source || "coingecko" }));
  }

  // b69: dedupe by id after the rename, before the cap, so the list tops back up to 400 unique ids.
  return dedupeCoinsById(chosen)
    .sort((a, b) => {
      const cap = (b.marketCap || 0) - (a.marketCap || 0);
      if (cap !== 0) return cap;
      return (a.rank ?? 999999) - (b.rank ?? 999999);
    })
    .slice(0, Math.max(0, limit));
}

function pickVerifiedDex(quotes: DexTokenRow[]): DexTokenRow | null {
  if (!quotes.length) return null;
  if (quotes.length === 1) return quotes[0];
  let best: DexTokenRow | null = null;
  let bestCount = 0;
  let bestReserve = -1;
  for (const anchor of quotes) {
    const count = quotes.filter((row) => pricesAgree(anchor.price || 0, row.price || 0)).length;
    const reserve = anchor.reserveUsd || 0;
    if (count > bestCount || (count === bestCount && reserve > bestReserve)) {
      best = anchor;
      bestCount = count;
      bestReserve = reserve;
    }
  }
  if (!best || bestCount < 2) return null;
  const cluster = quotes.filter((row) => pricesAgree(best.price || 0, row.price || 0));
  return [...cluster].sort((a, b) => (b.reserveUsd || 0) - (a.reserveUsd || 0))[0];
}

function pickVerifiedQuote(quotes: CoinMarket[]): CoinMarket | null {
  if (!quotes.length) return null;
  if (quotes.length === 1) return quotes[0];
  let best: CoinMarket | null = null;
  let bestCount = 0;
  let bestRank = SOURCE_ORDER.length + 1;
  for (const anchor of quotes) {
    const count = quotes.filter((quote) => pricesAgree(anchor.price, quote.price)).length;
    const rank = sourceRank(anchor.source);
    if (count > bestCount || (count === bestCount && rank < bestRank)) {
      best = anchor;
      bestCount = count;
      bestRank = rank;
    }
  }
  if (!best || bestCount < 2) return null;
  const cluster = quotes.filter((quote) => pricesAgree(best.price, quote.price));
  const ranked = [...cluster].sort((a, b) => sourceRank(a.source) - sourceRank(b.source));
  return ranked.reduce((row, donor) => (row === donor ? row : mergeCoinMarketStats(row, donor)), ranked[0]);
}

/** Yahoo fills only when the keyless lists are still short. It does not replace them. */
export function backupWithYahoo(primary: CoinMarket[], yahoo: CoinMarket[], floor = YAHOO_BACKUP_FLOOR): CoinMarket[] {
  const base = mergeVerifiedSeedLists([primary]);
  if (base.length >= floor) return base;
  const tagged = (yahoo || []).filter((coin) => coin && coin.price > 0).map((coin) => {
    const symbol = coin.symbol.toUpperCase();
    const id = coin.id && coin.id !== symbol.toLowerCase() ? coin.id : canonicalCryptoId(symbol);
    return blankCoin({
      ...coin,
      id,
      symbol,
      name: coinDisplayName(symbol, coin.name),
      source: "yahoo",
      blockchain: coin.blockchain || snapshotBlockchain(id, null, null),
    });
  });
  return mergeVerifiedSeedLists([base, tagged]);
}

function sparklineFromMarkets(row: Record<string, unknown>): number[] {
  const box = row.sparkline_in_7d;
  if (!box || typeof box !== "object") return [];
  const price = (box as { price?: unknown }).price;
  if (!Array.isArray(price)) return [];
  return price.map((point) => Number(point)).filter((point) => Number.isFinite(point) && point > 0);
}

export function coinsFromCoinGeckoMarkets(body: unknown): CoinMarket[] {
  if (!Array.isArray(body)) return [];
  const coins: CoinMarket[] = [];
  for (const raw of body) {
    const row = asRecord(raw);
    if (!row) continue;
    const id = String(row.id || "").trim().toLowerCase();
    const symbol = String(row.symbol || "").trim().toUpperCase();
    const price = num(row.current_price);
    if (!id || !symbol || price == null || !(price > 0)) continue;
    const change24h = num(row.price_change_percentage_24h_in_currency) ?? num(row.price_change_percentage_24h);
    const change7d = num(row.price_change_percentage_7d_in_currency);
    const change30d = num(row.price_change_percentage_30d_in_currency);
    coins.push(
      blankCoin({
        id,
        symbol,
        name: typeof row.name === "string" ? row.name : symbol,
        image: typeof row.image === "string" ? row.image : "",
        rank: num(row.market_cap_rank) ?? 999999,
        price,
        marketCap: num(row.market_cap) ?? 0,
        fdv: num(row.fully_diluted_valuation),
        volume24h: num(row.total_volume) ?? 0,
        change1h: num(row.price_change_percentage_1h_in_currency),
        change24h: change24h ?? 0,
        change7d: change7d ?? 0,
        high24h: num(row.high_24h),
        low24h: num(row.low_24h),
        circulatingSupply: num(row.circulating_supply),
        totalSupply: num(row.total_supply),
        maxSupply: num(row.max_supply),
        ath: num(row.ath),
        athDate: typeof row.ath_date === "string" ? row.ath_date : null,
        atl: num(row.atl),
        atlDate: typeof row.atl_date === "string" ? row.atl_date : null,
        blockchain: snapshotBlockchain(id, null, typeof row.asset_platform_id === "string" ? row.asset_platform_id : null),
        sparkline7d: sparklineFromMarkets(row),
        quotedAt: typeof row.last_updated === "string" ? row.last_updated : null,
        source: "coingecko",
        moves: { h24: change24h, d7: change7d, d30: change30d },
      })
    );
  }
  return coins;
}

export function coinsFromCoinPaprika(body: unknown): CoinMarket[] {
  if (!Array.isArray(body)) return [];
  const coins: CoinMarket[] = [];
  for (const raw of body) {
    const row = asRecord(raw);
    if (!row) continue;
    const symbol = String(row.symbol || "").trim().toUpperCase();
    const quotes = asRecord(row.quotes);
    const usd = quotes ? asRecord(quotes.USD) : null;
    const price = num(usd?.price);
    if (!symbol || price == null || !(price > 0)) continue;
    const paprikaId = String(row.id || "").trim().toLowerCase();
    const canonical = canonicalCryptoId(symbol);
    const id = canonical !== symbol.toLowerCase() ? canonical : paprikaId.replace(/^[a-z0-9]+-/, "") || canonical;
    const change24h = num(usd?.percent_change_24h);
    const change7d = num(usd?.percent_change_7d);
    const change30d = num(usd?.percent_change_30d);
    const platform = typeof row.platform === "string" ? row.platform.trim() : "";
    const maxSupply = positiveMarketStat(row.max_supply);
    const totalSupply = positiveMarketStat(row.total_supply);
    const sentFdv = positiveMarketStat(usd?.fully_diluted_valuation) ?? positiveMarketStat(row.fully_diluted_valuation);
    const fdvBasis = maxSupply ?? totalSupply;
    const fdv = sentFdv ?? (fdvBasis != null && price > 0 ? price * fdvBasis : null);
    const contracts = Array.isArray(row.contracts)
      ? row.contracts
          .map((item) => {
            const rec = asRecord(item);
            return rec ? { platform: typeof rec.platform === "string" ? rec.platform : "", contract: typeof rec.contract === "string" ? rec.contract : "" } : null;
          })
          .filter((item): item is { platform: string; contract: string } => !!item)
      : [];
    const chain = chainFromPaprikaCoin({
      type: typeof row.type === "string" ? row.type : "",
      symbol,
      name: typeof row.name === "string" ? row.name : symbol,
      platform,
      contracts,
    });
    coins.push(
      blankCoin({
        id,
        symbol,
        name: typeof row.name === "string" ? row.name : symbol,
        rank: num(row.rank) ?? 999999,
        price,
        marketCap: num(usd?.market_cap) ?? 0,
        fdv,
        fdvDerived: sentFdv == null && fdv != null,
        volume24h: num(usd?.volume_24h) ?? 0,
        change1h: num(usd?.percent_change_1h),
        change24h: change24h ?? 0,
        change7d: change7d ?? 0,
        high24h: num(usd?.high_24h),
        low24h: num(usd?.low_24h),
        circulatingSupply: positiveMarketStat(row.circulating_supply),
        totalSupply,
        maxSupply,
        ath: num(usd?.ath_price),
        athDate: typeof usd?.ath_date === "string" ? usd.ath_date : null,
        atl: num(usd?.atl_price),
        atlDate: typeof usd?.atl_date === "string" ? usd.atl_date : null,
        sparkline7d: Array.isArray(row.sparkline) ? row.sparkline.map((point) => num(point)).filter((point): point is number => point != null && point > 0) : [],
        paprikaId: paprikaId || undefined,
        blockchain: chain || (platform ? platformLabel(platform) : snapshotBlockchain(id, null, null)),
        quotedAt: typeof row.last_updated === "string" ? row.last_updated : null,
        source: "coinpaprika",
        moves: { h24: change24h, d7: change7d, d30: change30d },
      })
    );
  }
  return coins.sort((a, b) => a.rank - b.rank).slice(0, LIST_CAP);
}

export function coinsFromCoinCap(body: unknown): CoinMarket[] {
  const root = asRecord(body);
  const rows = Array.isArray(body) ? body : Array.isArray(root?.data) ? root.data : [];
  const coins: CoinMarket[] = [];
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const symbol = String(row.symbol || "").trim().toUpperCase();
    const price = num(row.priceUsd);
    if (!symbol || price == null || !(price > 0)) continue;
    const id = String(row.id || "").trim().toLowerCase() || canonicalCryptoId(symbol);
    const change24h = num(row.changePercent24Hr);
    coins.push(
      blankCoin({
        id,
        symbol,
        name: typeof row.name === "string" ? row.name : symbol,
        rank: num(row.rank) ?? 999999,
        price,
        marketCap: num(row.marketCapUsd) ?? 0,
        volume24h: num(row.volumeUsd24Hr) ?? 0,
        change24h: change24h ?? 0,
        source: "coincap",
        moves: { h24: change24h, d7: null, d30: null },
      })
    );
  }
  return coins;
}

const LEVERAGED = /(UP|DOWN|BULL|BEAR|\dL|\dS)$/;

export function coinsFromBinanceTickers(body: unknown): CoinMarket[] {
  const rows = Array.isArray(body) ? body : [];
  const coins: CoinMarket[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const row = asRecord(raw);
    if (!row) continue;
    const market = String(row.symbol || "").trim().toUpperCase();
    if (!market.endsWith("USDT")) continue;
    const symbol = market.slice(0, -4);
    if (!/^[A-Z0-9]{2,15}$/.test(symbol) || LEVERAGED.test(symbol) || seen.has(symbol)) continue;
    const price = num(row.lastPrice) ?? num(row.price);
    if (price == null || !(price > 0)) continue;
    seen.add(symbol);
    const change24h = num(row.priceChangePercent);
    const closeTime = num(row.closeTime);
    coins.push(
      blankCoin({
        id: canonicalCryptoId(symbol),
        symbol,
        name: symbol,
        price,
        volume24h: num(row.quoteVolume) ?? 0,
        change24h: change24h ?? 0,
        quotedAt: closeTime && closeTime > 1_000_000_000_000 ? new Date(closeTime).toISOString() : null,
        source: "binance",
        moves: { h24: change24h, d7: null, d30: null },
      })
    );
  }
  return coins.sort((a, b) => (b.volume24h || 0) - (a.volume24h || 0)).slice(0, LIST_CAP);
}

function tokenBookKey(chain: string, address: string): string {
  const net = chain.trim().toLowerCase();
  const id = address.trim();
  const stored = id.startsWith("0x") ? id.toLowerCase() : id;
  return `${net}:${stored}`;
}

export function dexRowsFromPaprikaPools(body: unknown): DexTokenRow[] {
  const root = asRecord(body);
  const pools = Array.isArray(body) ? body : Array.isArray(root?.results) ? root.results : [];
  const rows: DexTokenRow[] = [];
  for (const raw of pools) {
    const pool = asRecord(raw);
    if (!pool) continue;
    const tokens = Array.isArray(pool.tokens) ? pool.tokens : [];
    const first = asRecord(tokens[0]);
    const chain = String(pool.chain || first?.chain || "").trim().toLowerCase();
    const address = String(first?.id || "").trim();
    const booked = DEX_TOKEN_BOOK[tokenBookKey(chain, address)];
    const symbol = String(first?.symbol || booked?.symbol || "").trim().toUpperCase();
    const price = num(pool.price_usd);
    if (!symbol || !chain || price == null || !(price > 0) || !pegOk(symbol, price)) continue;
    const name = String(first?.name || booked?.name || symbol);
    const reserve = num(pool.liquidity_usd);
    const row: DexTokenRow = {
      id: `${chain}_${address || symbol.toLowerCase()}`,
      symbol,
      name: coinDisplayName(symbol, name),
      price,
      priceUnavailable: false,
      volume24h: num(pool.volume_usd_24h),
      network: dexNetworkLabel(chain),
      dex: String(pool.dex_name || pool.dex_id || "").trim(),
      detailId: dexDetailId(symbol),
      address: address ? `${chain}_${address}` : "",
      reserveUsd: reserve,
    };
    if (!dexRowClearsFloor(row)) continue;
    rows.push(row);
  }
  return rows;
}

function seedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { accept: "application/json", "user-agent": MARKET_USER_AGENT, ...extra };
}

async function fetchSeed(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const impl = seedFetchOverride ?? fetch;
  return impl(url, {
    headers: seedHeaders(headers),
    cache: "no-store",
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
}

async function readJson(res: Response): Promise<unknown> {
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchCoinGeckoLists(onReady?: (rows: CoinMarket[]) => void): Promise<CoinMarket[]> {
  // b63 TT P3: each page retries; a page that still fails is filled from the last good full list.
  const raw: unknown[] = [];
  let coins: CoinMarket[] = [];
  for (let page = 1; page <= COINGECKO_PAGES; page++) {
    const result = await readPageWithRetry(() => readCoinGeckoPage(page));
    raw.push(...result.rows);
    coins = coinsFromCoinGeckoMarkets(raw);
    if (coins.length) onReady?.(coins);
    if (result.rows.length < COINGECKO_PAGE_SIZE) break;
  }
  if (coins.length >= MARKET_LIST_TARGET) rememberFullList(coins);
  else if (coins.length) {
    const filled = fillFromLastGood(coins);
    if (filled.length > coins.length) {
      console.warn(`[crypto-seed] coingecko short pull ${coins.length}; kept last good list to ${filled.length}`);
      coins = filled;
      onReady?.(coins);
    }
  }
  if (coins.length) noteSeed("coingecko", 200, coins.length, null);
  else if (!seedAttempts.has("coingecko")) noteSeed("coingecko", null, 0, "no rows");
  return coins;
}

async function readCoinGeckoPage(page: number): Promise<PageResult> {
  const path = `/coins/markets?${CG_QUERY}&page=${page}`;
  const first = coinGeckoEndpoint();
  let res = await fetchSeed(`${first.base}${path}`, first.headers);
  if (!res.ok && first.mode !== "keyless" && (res.status === 401 || res.status === 403 || res.status === 429)) {
    const plain = coinGeckoEndpoint(process.env, true);
    res = await fetchSeed(`${plain.base}${path}`, plain.headers);
  }
  if (!res.ok) {
    console.error(`[crypto-seed] coingecko page ${page} status ${res.status}`);
    noteSeed("coingecko", res.status, 0, seedFailureReason("coingecko", res.status));
    return { rows: [], status: res.status, retryable: retryableStatus(res.status) };
  }
  const body = await readJson(res);
  return { rows: Array.isArray(body) ? body : [], status: res.status, retryable: !Array.isArray(body) };
}

async function fetchListedSeed(
  source: string,
  url: string,
  parse: (body: unknown) => CoinMarket[],
  headers: Record<string, string> = {}
): Promise<CoinMarket[]> {
  try {
    const res = await fetchSeed(url, headers);
    if (!res.ok) {
      noteSeed(source, res.status, 0, seedFailureReason(source, res.status));
      return [];
    }
    const rows = parse(await readJson(res));
    noteSeed(source, res.status, rows.length, rows.length ? null : "no rows");
    return rows;
  } catch (err) {
    noteSeed(source, null, 0, thrownSeedReason(err));
    throw err;
  }
}

async function settle<T>(label: string, work: Promise<T>, empty: T): Promise<T> {
  try {
    return await work;
  } catch (err) {
    console.error(`[crypto-seed] ${label} failed:`, err instanceof Error ? err.message.slice(0, 80) : "failed");
    return empty;
  }
}

export async function loadKeylessCryptoMarkets(opts?: { budgetMs?: number }): Promise<CoinMarket[]> {
  const budgetMs = opts?.budgetMs ?? KEYLESS_SEED_BUDGET_MS;
  const lists: CoinMarket[][] = [];
  const started = Date.now();
  const push = (rows: CoinMarket[]) => {
    if (rows.length) lists.push(rows);
  };
  const jobs: Promise<void>[] = [
    settle("coingecko", fetchCoinGeckoLists(push), [] as CoinMarket[]).then(push),
    settle("coinpaprika", fetchListedSeed("coinpaprika", PAPRIKA_TICKERS, coinsFromCoinPaprika), [] as CoinMarket[]).then(push),
    settle("binance", fetchListedSeed("binance", BINANCE_TICKERS, coinsFromBinanceTickers), [] as CoinMarket[]).then(push),
  ];
  const capKey = (process.env.COINCAP_API_KEY || "").trim();
  if (capKey) {
    jobs.push(
      settle(
        "coincap",
        fetchListedSeed("coincap", COINCAP_ASSETS, coinsFromCoinCap, { authorization: `Bearer ${capKey}` }),
        [] as CoinMarket[]
      ).then(push)
    );
  }
  const done = Promise.all(jobs).then(() => "done" as const);
  while (Date.now() - started < budgetMs) {
    const merged = mergeVerifiedSeedLists(lists);
    // Same bar as snapshotWorthSaving: at least 100 rows with a market cap, not Yahoo.
    // A short or cap-less list must not end the seed while CoinGecko is still in flight.
    if (seedRichEnough(merged)) return merged;
    const step = await Promise.race([done, sleep(50).then(() => "wait" as const)]);
    if (step === "done") break;
  }
  return mergeVerifiedSeedLists(lists);
}

let statDonorCache: { at: number; coins: CoinMarket[] } | null = null;
const STAT_DONOR_TTL_MS = 5 * 60 * 1000;

/** CoinGecko markets and CoinPaprika tickers, cached so a page read can fill empty stats. */
export async function loadKeylessStatDonors(): Promise<CoinMarket[]> {
  if (statDonorCache && Date.now() - statDonorCache.at < STAT_DONOR_TTL_MS) return statDonorCache.coins;
  const lists: CoinMarket[][] = [];
  await Promise.race([
    Promise.all([
      settle("coingecko-stats", fetchCoinGeckoLists(), [] as CoinMarket[]).then((rows) => {
        if (rows.length) lists.push(rows);
      }),
      settle(
        "coinpaprika-stats",
        fetchListedSeed("coinpaprika", PAPRIKA_TICKERS, coinsFromCoinPaprika),
        [] as CoinMarket[]
      ).then((rows) => {
        if (rows.length) lists.push(rows);
      }),
    ]),
    sleep(6_500),
  ]);
  const coins = lists.flat();
  if (coins.length) statDonorCache = { at: Date.now(), coins };
  return coins;
}

/** Tests replace the donor cache along with the seed fetch. */
export function resetStatDonorCache() {
  statDonorCache = null;
}

/** b64 TT P2: per-page retries for the DEX sources (429, 5xx, timeout or network error). */
export const DEX_PAGE_RETRY_DELAYS_MS = [400, 1_200];
let dexRetryDelays: number[] = DEX_PAGE_RETRY_DELAYS_MS;
/** Tests shorten the backoff. */
export function setDexRetryDelaysForTests(delays: number[] | null) {
  dexRetryDelays = delays ?? DEX_PAGE_RETRY_DELAYS_MS;
}

let lastRetryAfter: string | null = null;

function dexRetryableStatus(status: number): boolean {
  return status === 429 || status === 1015 || status >= 500;
}

/**
 * One DEX page with backoff. A page that still fails never sinks the other pages (b63: one thrown
 * timeout emptied the whole source and /status only said "did not return a list").
 */
async function fetchDexPage(
  url: string,
  headers: Record<string, string>,
  parse: (body: unknown) => DexTokenRow[]
): Promise<{ rows: DexTokenRow[]; failure: string | null; cached?: boolean }> {
  return dexSingleFlight(url, () => fetchDexPageOnce(url, headers, parse));
}

async function fetchDexPageOnce(
  url: string,
  headers: Record<string, string>,
  parse: (body: unknown) => DexTokenRow[]
): Promise<{ rows: DexTokenRow[]; failure: string | null; cached?: boolean }> {
  if (dexNegativeBlocked(url)) {
    const cached = gtCachedPage(url);
    return { rows: cached ?? [], failure: cached ? null : "backing off", cached: true };
  }
  const seen = dexEpoch();
  let failure: string | null = null;
  let gaveUp = false;
  for (let attempt = 0; attempt <= dexRetryDelays.length; attempt++) {
    if (attempt > 0) await sleep(dexRetryDelays[attempt - 1]);
    try {
      const res = await fetchSeed(url, headers);
      if (!res.ok) {
        failure = `HTTP ${res.status}`;
        const retryAfter = res.headers?.get?.("retry-after") ?? null;
        if (res.status === 429 || res.status === 1015) lastRetryAfter = retryAfter;
        // A Retry-After on a 429 is the wait. Do not spin the short retry loop.
        if ((res.status === 429 || res.status === 1015) && (retryAfter || "").trim()) {
          dexNoteGiveUp(url, retryAfter, seen);
          gaveUp = true;
          break;
        }
        if (res.status === 400) {
          dexNoteGiveUp(url, null, seen);
          gaveUp = true;
          return { rows: [], failure };
        }
        if (res.status === 429 || res.status === 1015 || res.status >= 500) markDexListDegraded(seen);
        if (dexRetryableStatus(res.status)) continue;
        return { rows: [], failure };
      }
      const body = await readJson(res);
      if (!body) {
        failure = "response was not JSON";
        continue;
      }
      const rows = parse(body);
      return { rows, failure: rows.length ? null : "empty list" };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      failure = name === "TimeoutError" || name === "AbortError" ? "timed out" : "network error";
      markDexListDegraded(seen);
    }
  }
  if (failure && !gaveUp) {
    dexNoteGiveUp(url, failure.startsWith("HTTP 429") || failure.startsWith("HTTP 1015") ? lastRetryAfter : null, seen);
  }
  return { rows: [], failure };
}

/** "HTTP 429 on 3 of 5 pages; timed out on 2 of 5 pages". Null when every page returned rows. */
export function dexSourceReason(failures: (string | null)[]): string | null {
  const total = failures.length;
  const counts = new Map<string, number>();
  for (const f of failures) if (f) counts.set(f, (counts.get(f) || 0) + 1);
  if (!counts.size) return null;
  return [...counts.entries()].map(([f, n]) => `${f} on ${n} of ${total} pages`).join("; ");
}

function noteDexSource(source: string, rows: DexTokenRow[], failures: (string | null)[]) {
  const reason = dexSourceReason(failures);
  if (rows.length) noteSeed(source, 200, rows.length, reason ? `partial: ${reason}` : null);
  else noteSeed(source, null, 0, reason || "no rows");
}

/**
 * b67 H-1: GeckoTerminal 429 handling. Pages run two at a time (not all at once). After a 429 the
 * source backs off (Retry-After when the header is present, otherwise at least 60 s), and each page that fails or is skipped is served
 * from its last good copy (up to 30 min old), so a rate limit never shrinks the DEX list.
 */
export const GT_BACKOFF_MS = 60_000;
export const GT_PAGE_CACHE_MAX_MS = 30 * 60_000;
const GT_CONCURRENCY = 2;
const gtPageCache = new Map<string, { rows: DexTokenRow[]; at: number }>();
let gtBackoffUntil = 0;

export function resetGeckoTerminalBackoffForTests() {
  gtPageCache.clear();
  gtBackoffUntil = 0;
}

/** Retry-After header (seconds or HTTP date) as ms, floored at GT_BACKOFF_MS and capped at 10 min. */
export function gtBackoffMs(retryAfter: string | null | undefined, now = Date.now()): number {
  let ms = 0;
  const raw = (retryAfter || "").trim();
  if (/^\d+$/.test(raw)) ms = Number(raw) * 1000;
  else if (raw) {
    const when = Date.parse(raw);
    if (Number.isFinite(when)) ms = when - now;
  }
  return Math.min(10 * 60_000, Math.max(GT_BACKOFF_MS, ms));
}

/** Last good copy of a page, or null when none is younger than GT_PAGE_CACHE_MAX_MS. */
export function gtCachedPage(url: string, now = Date.now()): DexTokenRow[] | null {
  const hit = gtPageCache.get(url);
  if (!hit || now - hit.at > GT_PAGE_CACHE_MAX_MS) return null;
  return hit.rows;
}

async function fetchGeckoTerminalRows(): Promise<{ rows: DexTokenRow[]; live: boolean }> {
  const urls = [
    `${GT_BASE}/networks/trending_pools?include=base_token,quote_token,dex,network&page=1`,
    ...GT_NETWORKS.map(
      (network) =>
        `${GT_BASE}/networks/${network}/pools?include=base_token,quote_token,dex,network&sort=h24_volume_usd_desc&page=1`
    ),
  ];
  const pages: { rows: DexTokenRow[]; failure: string | null }[] = new Array(urls.length);
  let live = false;
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const i = next++;
      const url = urls[i];
      if (Date.now() < gtBackoffUntil) {
        const cached = gtCachedPage(url);
        pages[i] = { rows: cached ?? [], failure: cached ? null : "backing off after HTTP 429" };
        continue;
      }
      const network = url.includes("/networks/") && !url.includes("trending_pools") ? url.split("/networks/")[1]?.split("/")[0] || "" : "";
      const page = await fetchDexPage(url, { accept: GT_ACCEPT, "user-agent": MARKET_USER_AGENT }, (body) =>
        parseMegafilterPage(body, network).filter((row) => dexRowClearsFloor(row) && pegOk(row.symbol, row.price || 0))
      );
      if (page.rows.length && !page.cached) {
        gtPageCache.set(url, { rows: page.rows, at: Date.now() });
        pages[i] = { rows: page.rows, failure: null };
        live = true;
        continue;
      }
      if (page.rows.length && page.cached) {
        pages[i] = { rows: page.rows, failure: null };
        continue;
      }
      if (page.failure === "HTTP 429" || page.failure === "HTTP 1015") {
        gtBackoffUntil = Date.now() + (lastRetryAfter ? dexBackoffMs(lastRetryAfter) : gtBackoffMs(null));
      }
      const cached = gtCachedPage(url);
      pages[i] = cached ? { rows: cached, failure: null } : page;
    }
  };
  await Promise.all(Array.from({ length: GT_CONCURRENCY }, () => worker()));
  const rows = pages.flatMap((page) => page.rows);
  noteDexSource("geckoterminal", rows, pages.map((page) => page.failure));
  return { rows, live };
}

async function fetchDexPaprikaRows(): Promise<{ rows: DexTokenRow[]; live: boolean }> {
  const pages = await Promise.all(
    DEX_NETWORKS.map((network) =>
      fetchDexPage(
        `https://api.dexpaprika.com/networks/${network}/pools/search?limit=30&orderBy=volume_usd_24h&sort=desc`,
        { accept: "application/json", "user-agent": MARKET_USER_AGENT },
        (body) => dexRowsFromPaprikaPools(body)
      )
    )
  );
  const rows = pages.flatMap((page) => page.rows);
  noteDexSource("dexpaprika", rows, pages.map((page) => page.failure));
  const live = pages.some((page) => page.rows.length > 0 && !page.cached);
  return { rows, live };
}

/** b64 TT P2: one line per DEX source for /status and the cron log, e.g. "GeckoTerminal: HTTP 429 on 5 of 5 pages". */
export function dexSourceSummary(report = lastCryptoSeedReport()): string {
  const names: Record<string, string> = { geckoterminal: "GeckoTerminal", dexpaprika: "DexPaprika" };
  return report
    .filter((row) => row.source in names)
    .map((row) => `${names[row.source]}: ${row.rows ? `${row.rows} rows${row.reason ? ` (${row.reason})` : ""}` : row.reason || "no rows"}`)
    .join("; ");
}

export async function loadKeylessDexMarkets(opts?: { budgetMs?: number }): Promise<{ rows: DexTokenRow[]; sources: string[] }> {
  const budgetMs = opts?.budgetMs ?? KEYLESS_SEED_BUDGET_MS;
  const found: { source: string; rows: DexTokenRow[] }[] = [];
  let live = false;
  const none = { rows: [] as DexTokenRow[], live: false };
  seedAttempts.delete("geckoterminal");
  seedAttempts.delete("dexpaprika");
  await Promise.race([
    Promise.all([
      settle("geckoterminal", fetchGeckoTerminalRows(), none).then((result) => {
        if (result.rows.length) found.push({ source: "geckoterminal", rows: result.rows });
        if (result.live) live = true;
      }),
      settle("dexpaprika", fetchDexPaprikaRows(), none).then((result) => {
        if (result.rows.length) found.push({ source: "dexpaprika", rows: result.rows });
        if (result.live) live = true;
      }),
    ]),
    sleep(budgetMs),
  ]);
  for (const source of ["geckoterminal", "dexpaprika"]) {
    if (!seedAttempts.has(source)) noteSeed(source, null, 0, `no answer within ${Math.round(budgetMs / 1000)} s`);
  }
  const rows = mergeDexSeedRows(found.map((item) => item.rows));
  const sources = found.filter((item) => item.rows.length).map((item) => item.source);
  // Cached pages can refill a list after every live fetch failed. That list stays stale.
  if (live) clearDexListDegraded();
  return { rows, sources };
}

/** Same-address prints that miss each other by more than 3× are dropped. */
export function mergeDexSeedRows(lists: DexTokenRow[][], limit = LIST_CAP): DexTokenRow[] {
  const groups = new Map<string, DexTokenRow[]>();
  for (const list of lists) {
    for (const row of list || []) {
      if (!row || row.price == null || !(row.price > 0)) continue;
      if (!pegOk(row.symbol, row.price)) continue;
      const key = `${(row.network || "").toLowerCase()}|${(row.address || row.symbol).toLowerCase()}`;
      const bucket = groups.get(key) || [];
      bucket.push(row);
      groups.set(key, bucket);
    }
  }
  const kept: DexTokenRow[] = [];
  for (const quotes of groups.values()) {
    const pick = pickVerifiedDex(quotes);
    if (pick) kept.push(pick);
  }
  return kept
    .sort((a, b) => (b.volume24h || 0) - (a.volume24h || 0))
    .slice(0, limit);
}
