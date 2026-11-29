/**
 * GET /api/crypto/dex
 * Returns the DEX rows collected inside the cold-tab budget, or the cached list.
 * Cache-Control uses s-maxage and stale-while-revalidate so the CDN keeps that list.
 * Always JSON. A source that is fully down is a plain sentence, never an HTTP 502.
 *
 * DEX-FALLBACK-1: a 429, 400, 5xx or timeout serves the last good list labelled
 * stale, or a clear empty state. An unknown pair or id is a 4xx and does not
 * replace the list cached for everyone else.
 */
import { NextResponse } from "next/server";
import { dexBody } from "@/lib/crypto-api-body";
import { readSharedDexBoard } from "@/lib/crypto-board-store";
import { readDexSnapshot } from "@/lib/crypto-snapshot";
import { dexResponseCacheControl, parseMegafilterPage, type DexTokenRow } from "@/lib/crypto-dex";
import { GECKOTERMINAL_ACCEPT } from "@/lib/crypto-coingecko";
import { dexPublicGet } from "@/lib/crypto-keyless-seed";
import {
  DEX_EMPTY_STATE,
  DEX_NOT_FOUND,
  dexListDegraded,
  dexStaleNotice,
  loadDexKey,
  type DexLoadResult,
} from "@/lib/dex-fallback";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

function lookupId(req?: Request): { kind: "none" } | { kind: "invalid" } | { kind: "id"; id: string } {
  if (!req) return { kind: "none" };
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return { kind: "none" };
  }
  if (!url.searchParams.has("pair") && !url.searchParams.has("id")) return { kind: "none" };
  const id = (url.searchParams.get("pair") ?? url.searchParams.get("id") ?? "").trim();
  if (!id || id.length > 120 || /[\s<>"'\\]/.test(id)) return { kind: "invalid" };
  return { kind: "id", id };
}

async function fetchDexLookup(id: string): Promise<DexLoadResult<DexTokenRow>> {
  const url = `https://api.geckoterminal.com/api/v2/search/pools?query=${encodeURIComponent(id)}&include=base_token,quote_token,dex`;
  try {
    const res = await dexPublicGet(url, { accept: GECKOTERMINAL_ACCEPT });
    if (res.status === 400 || res.status === 404) return { ok: false, status: res.status, clientError: true };
    if (!res.ok) return { ok: false, status: res.status, retryAfter: res.headers.get("retry-after"), clientError: false };
    const rows = parseMegafilterPage(await res.json()).filter((row) => row.price != null && row.price > 0);
    if (!rows.length) return { ok: false, status: 404, clientError: true };
    return { ok: true, data: rows[0], at: new Date().toISOString() };
  } catch {
    return { ok: false, status: 0, clientError: false };
  }
}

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
    { headers: NO_STORE }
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

async function dexLookupResponse(id: string) {
  const hit = await loadDexKey(`lookup:${id}`, () => fetchDexLookup(id), { clientInput: true });
  if (hit.kind === "missing") {
    return NextResponse.json({ ok: false, error: DEX_NOT_FOUND }, { status: 404, headers: NO_STORE });
  }
  if (hit.kind === "empty") return emptyList();
  return NextResponse.json(
    {
      ok: true,
      data: [hit.data],
      total: 1,
      notice: hit.kind === "stale" ? dexStaleNotice(hit.at) : null,
      printedAt: hit.at,
      stale: hit.kind === "stale",
    },
    { headers: NO_STORE }
  );
}

/** The signed-in DEX tab reads the same snapshot as the public page. */
export async function GET(req?: Request) {
  const lookup = lookupId(req);
  if (lookup.kind === "invalid") {
    return NextResponse.json({ ok: false, error: DEX_NOT_FOUND }, { status: 400, headers: NO_STORE });
  }
  if (lookup.kind === "id") return dexLookupResponse(lookup.id);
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
