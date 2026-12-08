/**
 * Crypto-tab NZ$ line. The figure is the same Last OK snapshot the home FX
 * line prints (4 decimal places). A missing or non-positive rate is an
 * explicit gap — never "Loading…", and never 0.
 */
import { formatFxInput, type FxRatesToNZD } from "@/lib/currency";

export const CRYPTO_NZD_RATE_UNAVAILABLE = "NZ$ rate unavailable —";

/** Null means the server checked and there is no sourced rate. Undefined means it did not finish. */
export type CryptoFxSeed = { rates: FxRatesToNZD; asOf: string } | null;

/** After the markets index is ready, this is all the body will wait for the FX seed. */
export const CRYPTO_FX_TAIL_MS = 600;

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
      AUD: Number.isFinite(aud) && aud > 0 ? aud : Number.NaN,
    },
  };
  return cryptoNzdPerUsd(seed) == null ? null : seed;
}

/**
 * The hook's sourced rate wins over a null server seed. A positive server
 * seed stands until the hook has its own rate.
 */
export function pickCryptoFxSeed(
  initialFx: CryptoFxSeed | undefined,
  hook: { rates: FxRatesToNZD; asOf: string | null } | null,
): CryptoFxSeed | null {
  const hookSeed: CryptoFxSeed | null = hook?.asOf ? { rates: hook.rates, asOf: hook.asOf } : null;
  if (cryptoNzdPerUsd(hookSeed) != null) return hookSeed;
  if (cryptoNzdPerUsd(initialFx) != null) return initialFx ?? null;
  return null;
}

export function cryptoFxSettled(initialFx: CryptoFxSeed | undefined, hookReady: boolean): boolean {
  return initialFx !== undefined || hookReady;
}

/**
 * The FX read starts with the index. Once the index is in, wait only the
 * tail. A timeout is undefined so the client hook fills the line. Null is
 * reserved for a snapshot that actually had no sourced rate.
 */
export function cryptoFxAfterIndex(
  fxPromise: Promise<CryptoFxSeed | undefined>,
  tabIsCrypto: boolean,
  tailMs = CRYPTO_FX_TAIL_MS,
): Promise<CryptoFxSeed | undefined> {
  if (!tabIsCrypto) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    fxPromise.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), tailMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Visible NZ$ clause. Call only once the page has a seed or the hook has settled. */
export function cryptoNzdFxLine(seed: CryptoFxSeed | undefined): string {
  const rate = cryptoNzdPerUsd(seed);
  if (rate == null) return CRYPTO_NZD_RATE_UNAVAILABLE;
  return `1 USD = NZ$${formatFxInput(rate)}`;
}
