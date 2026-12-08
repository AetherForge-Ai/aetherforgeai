/**
 * Crypto-tab NZ$ line. The figure is the same Last OK snapshot the home FX
 * line prints (4 decimal places). A missing or non-positive rate is an
 * explicit gap — never "Loading…", and never 0.
 */
import { formatFxInput, type FxRatesToNZD } from "@/lib/currency";

export const CRYPTO_NZD_RATE_UNAVAILABLE = "NZ$ rate unavailable —";

/** Null means the server checked and there is no sourced rate. */
export type CryptoFxSeed = { rates: FxRatesToNZD; asOf: string } | null;

type FxLike = {
  sourced?: boolean;
  asOf?: string | null;
  ratesToNZD?: Partial<FxRatesToNZD> | null;
} | null | undefined;

/** NZD per 1 USD when the seed would print a positive 4dp rate. Otherwise null. */
export function cryptoNzdPerUsd(seed: CryptoFxSeed | undefined): number | null {
  if (!seed?.asOf) return null;
  const rate = Number(seed.rates?.USD);
  if (!Number.isFinite(rate) || !(rate > 0)) return null;
  const shown = formatFxInput(rate);
  if (!shown || !(Number(shown) > 0)) return null;
  return rate;
}

/**
 * Seed for the crypto tab from a Last OK snapshot. The baseline table
 * (sourced: false) and a zero USD rate are not today's rate.
 */
export function cryptoFxSeed(snap: FxLike): CryptoFxSeed {
  if (!snap?.sourced || !snap.asOf) return null;
  const usd = Number(snap.ratesToNZD?.USD);
  const aud = Number(snap.ratesToNZD?.AUD);
  const nzd = Number(snap.ratesToNZD?.NZD);
  const seed: CryptoFxSeed = {
    asOf: snap.asOf,
    rates: {
      NZD: Number.isFinite(nzd) && nzd > 0 ? nzd : 1,
      USD: usd,
      AUD: Number.isFinite(aud) && aud > 0 ? aud : 0,
    },
  };
  return cryptoNzdPerUsd(seed) == null ? null : seed;
}

/** Visible NZ$ clause. Call only once the page has a seed or the hook has settled. */
export function cryptoNzdFxLine(seed: CryptoFxSeed | undefined): string {
  const rate = cryptoNzdPerUsd(seed);
  if (rate == null) return CRYPTO_NZD_RATE_UNAVAILABLE;
  return `1 USD = NZ$${formatFxInput(rate)}`;
}
