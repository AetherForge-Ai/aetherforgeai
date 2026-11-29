/**
 * GET /api/crypto/dex
 * Returns the DEX rows collected inside the cold-tab budget, or the cached list.
 * Cache-Control uses s-maxage and stale-while-revalidate so the CDN keeps that list.
 * Always JSON. A source that is fully down is a plain sentence, never an HTTP 502.
 *
 * DEX-FALLBACK-1: a 429, 400, 5xx or timeout serves the last good list labelled
 * stale, or a clear empty state.
 */
import { NextResponse } from "next/server";
import { dexBody } from "@/lib/crypto-api-body";
import { readSharedDexBoard } from "@/lib/crypto-board-store";
import { readDexSnapshot } from "@/lib/crypto-snapshot";
import { dexResponseCacheControl, type DexTokenRow } from "@/lib/crypto-dex";
import { DEX_EMPTY_STATE, dexListDegraded, dexStaleNotice } from "@/lib/dex-fallback";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };
/** A degraded list is still useful. A short CDN cache keeps the worker off the hot path. */
const STALE_CACHE = { "cache-control": "public, s-maxage=30, stale-while-revalidate=60" };

function staleList(rows: DexTokenRow[], at: string | null) {
  return NextResponse.json(
    {
      ok: true,
      data: rows,
      total: rows.length,
      notice: dexStaleNotice(at),
      printedAt: at,
      stale: true,
    },
    { headers: STALE_CACHE }
  );
}

function emptyList(notice?: string | null) {
  return NextResponse.json(
    {
      ok: true,
      data: [],
      total: 0,
      notice: notice || DEX_EMPTY_STATE,
      printedAt: null,
      stale: false,
      empty: true,
    },
    { headers: NO_STORE }
  );
}

/** The signed-in DEX tab reads the same snapshot as the public page. */
export async function GET() {
  try {
    const page = await readSharedDexBoard({ revalidate: true });
    if (!page.rows.length) return emptyList(page.notice);
    if (dexListDegraded()) return staleList(page.rows, page.at);
    return NextResponse.json(dexBody(page.rows, { notice: page.notice, printedAt: page.at ?? null }), {
      headers: { "cache-control": dexResponseCacheControl(page.rows.length) },
    });
  } catch (err: unknown) {
    console.error("[api/crypto/dex] error:", err);
    try {
      const saved = await readDexSnapshot();
      const rows = (saved?.rows ?? []).filter((row) => row.price != null && row.price > 0);
      if (rows.length) return staleList(rows, saved?.at ?? null);
    } catch {
      // The snapshot read failed too. The empty state is the answer.
    }
    return emptyList();
  }
}
