/**
 * DEX-FALLBACK-1. One in-flight fetch per key, a short negative cache, and
 * Retry-After clamped to a bound. A 400 for one pair does not replace another
 * key's last good copy. No new store: the map lives in the isolate, and the
 * DEX snapshot remains the list cache.
 */

const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const NEGATIVE_MS = 2_000;

export const DEX_EMPTY_STATE = "No DEX list is saved yet. Live prices are not available right now.";
export const DEX_NOT_FOUND = "That DEX pair was not found.";

export function dexStaleNotice(at: string | null): string {
  if (!at) return "Stale DEX list. No as-of time is stored. The latest refresh did not return a list.";
  return `Stale DEX list as of ${at}. The latest refresh did not return a list.`;
}

export type DexLoadResult<T> =
  | { ok: true; data: T; at: string }
  | { ok: false; status: number; retryAfter?: string | null; clientError?: boolean };

export type DexGateHit<T> =
  | { kind: "fresh"; data: T; at: string }
  | { kind: "stale"; data: T; at: string }
  | { kind: "empty" }
  | { kind: "missing" };

interface Saved<T> {
  data: T;
  at: string;
}

let nowFn: () => number = () => Date.now();
let listDegraded = false;
/** Bumped when a pull succeeds so a page still retrying cannot mark that pull failed. */
let degradeEpoch = 0;
const blockedUntil = new Map<string, number>();
const clientMiss = new Set<string>();
const lastGood = new Map<string, Saved<unknown>>();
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
  clientMiss.clear();
  lastGood.clear();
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

/** Stop calling this URL until Retry-After (or the short window) elapses. The list is degraded. */
export function dexNoteGiveUp(key: string, retryAfter: string | null, seen = degradeEpoch): void {
  blockedUntil.set(key, dexNow() + dexBackoffMs(retryAfter));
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

function remembered<T>(key: string): Saved<T> | null {
  return (lastGood.get(key) as Saved<T> | undefined) ?? null;
}

async function settleDexKey<T>(
  key: string,
  run: () => Promise<DexLoadResult<T>>,
  clientInput: boolean
): Promise<DexGateHit<T>> {
  let result: DexLoadResult<T>;
  try {
    result = await run();
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    result = { ok: false, status: timedOut ? 0 : 0, clientError: false };
  }
  if (result.ok === true) {
    lastGood.set(key, { data: result.data, at: result.at });
    blockedUntil.delete(key);
    clientMiss.delete(key);
    return { kind: "fresh", data: result.data, at: result.at };
  }
  const failed = result as { status: number; retryAfter?: string | null; clientError?: boolean };
  const clientError = clientInput && failed.clientError === true && (failed.status === 400 || failed.status === 404);
  if (clientError) {
    clientMiss.add(key);
    blockedUntil.set(key, dexNow() + dexBackoffMs(null));
    return { kind: "missing" };
  }
  if (!clientInput) markDexListDegraded();
  blockedUntil.set(key, dexNow() + dexBackoffMs(failed.retryAfter));
  const saved = remembered<T>(key);
  if (saved) return { kind: "stale", data: saved.data, at: saved.at };
  return { kind: "empty" };
}

/**
 * One load per key. A blocked key serves its own last good copy, or a miss
 * when this key was a bad pair. It never reads another key's copy.
 */
export function loadDexKey<T>(
  key: string,
  run: () => Promise<DexLoadResult<T>>,
  opts?: { clientInput?: boolean }
): Promise<DexGateHit<T>> {
  const clientInput = opts?.clientInput === true;
  if (dexNegativeBlocked(key)) {
    if (clientMiss.has(key)) return Promise.resolve({ kind: "missing" });
    const saved = remembered<T>(key);
    if (saved) return Promise.resolve({ kind: "stale", data: saved.data, at: saved.at });
    return Promise.resolve({ kind: "empty" });
  }
  return dexSingleFlight(key, () => settleDexKey(key, run, clientInput));
}
