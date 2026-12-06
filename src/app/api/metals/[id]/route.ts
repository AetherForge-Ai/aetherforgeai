import { NextResponse } from "next/server";
import { formatQuantity } from "@/lib/currency";
import { z } from "zod";
import { getTradeSessionUser } from "@/lib/session";
import { totalumSdk } from "@/lib/totalum";
import { getMetalsSpot, type MetalKey } from "@/lib/metals";
import { quotedMetalNzd } from "@/lib/metal-valuation";
import { archiveClosedPositionAlerts, recordMetalTrade } from "@/lib/transactions";
import { TRADE_CONFIRM_REQUIRED } from "@/lib/trade-confirm";

export const dynamic = "force-dynamic";

const updateSchema = z.object({
  ounces: z.number().positive().optional(),
  purchase_price_per_oz: z.number().positive().optional(),
});

// Verify the metal holding exists AND belongs to the current user.
async function loadOwnedMetal(id: string, userId: string) {
  const res = await totalumSdk.crud.getRecordById("precious_metal", id);
  const record = (res as any)?.data;
  if (!record) return null;
  const ownerId =
    typeof record.user === "object" && record.user !== null ? record.user._id : record.user;
  if (String(ownerId) !== String(userId)) return null;
  return record;
}

// PUT /api/metals/[id] — edit a metal holding
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const user = await getTradeSessionUser();
    if (!user) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

    const owned = await loadOwnedMetal(id, user._id);
    if (!owned) return NextResponse.json({ ok: false, error: "Holding not found" }, { status: 404 });

    const body = (await req.json().catch(() => ({}))) as unknown;
    const parsed = updateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: parsed.error.flatten() }, { status: 400 });
    }

    await totalumSdk.crud.editRecordById("precious_metal", id, { ...parsed.data });
    console.log(`[api/metals/${id}] PUT updated for user ${user._id}`);

    return NextResponse.json({ ok: true, data: { _id: id, ...parsed.data } });
  } catch (err: any) {
    console.error("[api/metals/[id]] PUT error:", err);
    return NextResponse.json({ ok: false, error: err?.message || "Failed to update metal" }, { status: 500 });
  }
}

/**
 * DELETE /api/metals/[id] — SELL a metal holding at today's spot price.
 *
 * Supports partial sales via query param:
 *   DELETE /api/metals/[id]              → sell entire holding
 *   DELETE /api/metals/[id]?ounces=2.5   → sell 2.5 oz only; remainder stays
 *
 * Selling credits cash, books realized P&L against the price paid, and logs the
 * movement in the Transaction Center. If the remaining balance is effectively
 * zero the record is removed; otherwise ounces are reduced in place.
 */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const user = await getTradeSessionUser();
    if (!user) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

    const body = (await req.json().catch(() => null)) as { confirm?: unknown } | null;
    const queryConfirm = new URL(req.url).searchParams.get("confirm") === "true";
    if (body?.confirm !== true && !queryConfirm) {
      return NextResponse.json({ ok: false, error: TRADE_CONFIRM_REQUIRED }, { status: 400 });
    }

    const owned = await loadOwnedMetal(id, user._id);
    if (!owned) return NextResponse.json({ ok: false, error: "Holding not found" }, { status: 404 });

    const metal = owned.metal as MetalKey;
    const heldOunces = Number(owned.ounces) || 0;
    const avgCost = Number(owned.purchase_price_per_oz) || 0;

    if (heldOunces <= 0) {
      return NextResponse.json({ ok: false, error: "No ounces left to sell" }, { status: 400 });
    }

    // Optional partial quantity from ?ounces=
    const url = new URL(req.url);
    const ouncesParam = url.searchParams.get("ounces");
    let sellOunces = heldOunces;
    if (ouncesParam != null && ouncesParam !== "") {
      const requested = Number(ouncesParam);
      if (!isFinite(requested) || requested <= 0) {
        return NextResponse.json({ ok: false, error: "ounces must be a positive number" }, { status: 400 });
      }
      if (requested > heldOunces + 1e-9) {
        return NextResponse.json(
          { ok: false, error: `You only hold ${formatQuantity(heldOunces)} oz of ${metal}` },
          { status: 400 }
        );
      }
      sellOunces = requested;
    }

    // The transaction panel sends the reviewed price, fee and date.
    // Older callers omit them and still sell at today's spot.
    const priceParam = url.searchParams.get("price");
    const feesParam = url.searchParams.get("fees");
    const dateParam = url.searchParams.get("date");
    let priceNZD = 0;
    let pricedByCaller = false;
    if (priceParam != null && priceParam !== "") {
      const requested = Number(priceParam);
      if (!Number.isFinite(requested) || requested <= 0) {
        return NextResponse.json({ ok: false, error: "price must be a positive number" }, { status: 400 });
      }
      priceNZD = requested;
      pricedByCaller = true;
    } else {
      const spot = await getMetalsSpot();
      priceNZD = quotedMetalNzd(spot[metal]?.nzdPerOz) ?? 0;
      if (!(priceNZD > 0)) {
        return NextResponse.json({ ok: false, error: "Could not resolve live spot price" }, { status: 502 });
      }
    }
    let fees = 0;
    if (feesParam != null && feesParam !== "") {
      const requested = Number(feesParam);
      if (!Number.isFinite(requested) || requested < 0) {
        return NextResponse.json({ ok: false, error: "fees must be zero or greater" }, { status: 400 });
      }
      fees = requested;
    }
    let executedAt: string | undefined;
    if (dateParam != null && dateParam !== "") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
        return NextResponse.json({ ok: false, error: "date must be yyyy-mm-dd" }, { status: 400 });
      }
      // A chosen day is a civil date. Noon UTC would print as 1:00 am the next day.
      executedAt = dateParam;
    }

    const isPartial = sellOunces < heldOunces - 1e-9;
    const remaining = Math.max(0, heldOunces - sellOunces);

    // Change the holding first, then the ledger. recordMetalTrade restores cash
    // if the ledger row is not stored; this block restores ounces if that happens
    // so a ledger row cannot exist without the matching holding change.
    if (remaining <= 1e-9) {
      await totalumSdk.crud.deleteRecordById("precious_metal", id);
    } else {
      await totalumSdk.crud.editRecordById("precious_metal", id, { ounces: remaining });
    }
    let trade;
    try {
      trade = await recordMetalTrade(user, {
        side: "sell",
        metal,
        ounces: sellOunces,
        pricePerOzNZD: priceNZD,
        avgCostNZD: avgCost,
        fees,
        executedAt,
        notes: isPartial
          ? `Partial sell ${sellOunces} oz`
          : pricedByCaller
            ? "Sold"
            : "Sold at spot",
      });
    } catch (err) {
      if (remaining <= 1e-9) {
        await totalumSdk.crud
          .createRecord("precious_metal", {
            metal,
            ounces: heldOunces,
            purchase_price_per_oz: avgCost,
            user: user._id,
          })
          .catch((rollbackErr) => console.error("[api/metals] Failed to restore sold holding:", rollbackErr));
      } else {
        await totalumSdk.crud
          .editRecordById("precious_metal", id, { ounces: heldOunces })
          .catch((rollbackErr) => console.error("[api/metals] Failed to restore ounces:", rollbackErr));
      }
      throw err;
    }

    if (remaining <= 1e-9) {
      await archiveClosedPositionAlerts(user._id, metal === "gold" ? "GOLD" : "SILVER", 0);
      console.log(
        `[api/metals/${id}] SOLD ALL ${sellOunces}oz ${metal} @ ${priceNZD} NZD for user ${user._id} → cash ${trade.cashBalance}, realized ${trade.realizedNZD}`
      );
    } else {
      console.log(
        `[api/metals/${id}] PARTIAL SELL ${sellOunces}oz ${metal} @ ${priceNZD} NZD (remaining ${remaining}oz) for user ${user._id} → cash ${trade.cashBalance}, realized ${trade.realizedNZD}`
      );
    }

    const proceeds = Math.abs(trade.transaction?.total ?? sellOunces * priceNZD);

    return NextResponse.json({
      ok: true,
      data: {
        _id: id,
        cashBalance: trade.cashBalance,
        realizedNZD: trade.realizedNZD,
        proceeds,
        pricePerOzNZD: priceNZD,
        soldOunces: sellOunces,
        remainingOunces: remaining <= 1e-9 ? 0 : remaining,
        partial: isPartial,
      },
    });
  } catch (err: any) {
    console.error("[api/metals/[id]] DELETE error:", err);
    return NextResponse.json({ ok: false, error: err?.message || "Failed to sell metal" }, { status: 500 });
  }
}