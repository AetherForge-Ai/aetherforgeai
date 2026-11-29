/**
 * DEX-FALLBACK-1. One in-flight fetch per page URL, a short negative cache,
 * and Retry-After clamped to a bound. The map lives in the isolate and only
 * holds page URLs. The DEX snapshot remains the list cache.
 */

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const NEGATIVE_MS = 2_000;
/** Page URLs only. Evict expired, then the oldest, so the isolate map stays bounded. */
const BLOCKED_CAP = 64;

export const DEX_EMPTY_STATE = "No DEX list is saved yet. Live prices are not available right now.";

export function dexStaleNotice(at: string | null): string {
  if (!at) return "Stale DEX list. No as-of time is stored. The latest refresh did not return a list.";
  return `Stale DEX list as of ${at}. The latest refresh did not return a list.`;
}

let nowFn: () => number = () => Date.now();
let listDegraded = false;
/** Bumped when a pull succeeds so a page still retrying cannot mark that pull failed. */
let degradeEpoch = 0;
const blockedUntil = new Map<string, number>();
const inflight = new Map<string, Promise<unknown>>();

export function dexNow(): number {
  return nowFn();
}

/** Tests move the clock. Production uses Date.now. */
export function setDexClockForTests(clock: (() => number) | null): void {
  nowFn = clock ?? (() => Date.now());
}

export function resetDexUpstreamForTests(): void {
  nowFn = () => Date.now();
  listDegraded = false;
  degradeEpoch = 0;
  blockedUntil.clear();
  inflight.clear();
}

export function dexEpoch(): number {
  return degradeEpoch;
}

export function markDexListDegraded(seen = degradeEpoch): void {
  if (seen === degradeEpoch) listDegraded = true;
}

export function clearDexListDegraded(): void {
  listDegraded = false;
  degradeEpoch += 1;
}

export function dexListDegraded(): boolean {
  return listDegraded;
}

/**
 * Retry-After as milliseconds. Seconds or an HTTP date. Missing or unreadable
 * values use the short negative-cache window. The result stays inside 1s..10min.
 */
export function dexBackoffMs(retryAfter: string | null | undefined, now = dexNow()): number {
  const raw = (retryAfter ?? "").trim();
  if (!raw) return NEGATIVE_MS;
  if (/^\d+$/.test(raw)) return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Number(raw) * 1000));
  const when = Date.parse(raw);
  if (!Number.isFinite(when)) return NEGATIVE_MS;
  return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, when - now));
}

export function dexNegativeBlocked(key: string, now = dexNow()): boolean {
  return (blockedUntil.get(key) ?? 0) > now;
}

export function dexBlockedCount(): number {
  return blockedUntil.size;
}

function rememberBlock(key: string, until: number): void {
  if (blockedUntil.has(key)) blockedUntil.delete(key);
  const now = dexNow();
  for (const [cached, expiry] of blockedUntil) {
    if (expiry <= now) blockedUntil.delete(cached);
  }
  while (blockedUntil.size >= BLOCKED_CAP) {
    const oldest = blockedUntil.keys().next().value;
    if (oldest === undefined) break;
    blockedUntil.delete(oldest);
  }
  blockedUntil.set(key, until);
}

/** Stop calling this page URL until Retry-After (or the short window) elapses. The list is degraded. */
export function dexNoteGiveUp(key: string, retryAfter: string | null, seen = degradeEpoch): void {
  rememberBlock(key, dexNow() + dexBackoffMs(retryAfter));
  markDexListDegraded(seen);
}

export function dexSingleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const job = run().finally(() => {
    if (inflight.get(key) === job) inflight.delete(key);
  });
  inflight.set(key, job);
  return job;
}
