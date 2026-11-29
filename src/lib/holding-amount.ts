/**
 * Turn an NZD cash amount into a holding quantity at the current price.
 * The saved row is still quantity and unit price. No extra ledger fields.
 * The ledger stores every quantity with round(quantity, 6), so the figure
 * shown here is already at that precision for both shares and crypto.
 */

import { roundFxRate } from "@/lib/currency";

/** Ledger quantity precision. Shares and crypto both use round(quantity, 6). */
const SHARE_QUANTITY_DP = 6;
const CRYPTO_QUANTITY_DP = SHARE_QUANTITY_DP;
const QUANTITY_DP = CRYPTO_QUANTITY_DP;

/** An amount above this, or a quantity above this, is refused. */
const MAX_HOLDING_FIGURE = 1e12;

export const AMOUNT_NO_PRICE_NOTE =
  "No current price in NZ dollars, so an amount can't be turned into a quantity.";

export type CashAmountCode = "no-price" | "non-numeric" | "zero" | "negative" | "too-large" | "too-small";

export interface CashAmountInput {
  amount: string;
  /** Current unit price in the trade currency. */
  price: number | null | undefined;
  currency?: "NZD" | "AUD" | "USD";
  /** NZD per 1 unit of the trade currency. Ignored for NZD. */
  fxRate?: number | null;
  assetType: "stock" | "crypto";
}

export type QuantityEntry =
  | { ok: true; quantity: number; price: number; priceNzd: number; amountNzd: number }
  | { ok: false; code: CashAmountCode; message: string };

/** Half-up at 6 decimal places, the same round(quantity, 6) the ledger saves. */
function roundHoldingQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) return quantity;
  const f = 10 ** QUANTITY_DP;
  return Math.round((quantity + Number.EPSILON) * f) / f;
}

function positive(value: number | null | undefined): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return n > 0 && Number.isFinite(n) ? n : null;
}

/** Current unit price in NZ dollars, or null when it can't be priced. */
export function nzdUnitPrice(
  price: number | null | undefined,
  currency: "NZD" | "AUD" | "USD" | string = "NZD",
  fxRate?: number | null
): number | null {
  const unit = positive(price);
  if (unit == null) return null;
  if (!currency || currency === "NZD") return unit;
  const fx = positive(fxRate);
  if (fx == null) return null;
  const nzd = unit * roundFxRate(fx);
  return nzd > 0 && Number.isFinite(nzd) ? nzd : null;
}

function fail(code: CashAmountCode, message: string): QuantityEntry {
  return { ok: false, code, message };
}

function failureMessage(code: CashAmountCode): string {
  if (code === "no-price") return AMOUNT_NO_PRICE_NOTE;
  if (code === "non-numeric") return "Enter a number.";
  if (code === "zero") return "Amount must be greater than zero.";
  if (code === "negative") return "Amount can't be negative.";
  if (code === "too-small") return "That amount is too small at the current price.";
  return "That amount is too large.";
}

/** True when the amount could not be turned into a quantity. */
export function isFailedQuantityEntry(
  entry: QuantityEntry | null | undefined
): entry is { ok: false; code: CashAmountCode; message: string } {
  return !!entry && entry.ok === false;
}

function parseAmount(raw: string): { value: number; code: "" | "non-numeric" | "zero" | "negative" | "too-large" } {
  let text = String(raw ?? "")
    .trim()
    .replace(/NZ\$/gi, "")
    .replace(/[$,\s]/g, "");
  if (!text) return { value: 0, code: "non-numeric" };
  if (text.startsWith("+")) text = text.slice(1);
  let neg = false;
  if (text.startsWith("-")) {
    neg = true;
    text = text.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(text)) return { value: 0, code: "non-numeric" };
  const value = Number(text);
  if (!Number.isFinite(value) || value > MAX_HOLDING_FIGURE) return { value: 0, code: "too-large" };
  if (value === 0) return { value: 0, code: "zero" };
  if (neg) return { value, code: "negative" };
  return { value, code: "" };
}

/**
 * Quantity for an NZD amount at the current price.
 * `price` on a success is the native unit price, the same field a typed quantity saves.
 */
export function quantityEntryFromCashAmount(input: CashAmountInput): QuantityEntry {
  const price = positive(input.price);
  const priceNzd = nzdUnitPrice(input.price, input.currency || "NZD", input.fxRate);
  if (price == null || priceNzd == null) return fail("no-price", AMOUNT_NO_PRICE_NOTE);

  const parsed = parseAmount(input.amount);
  if (parsed.code !== "") return fail(parsed.code, failureMessage(parsed.code));
  const rawQty = parsed.value / priceNzd;
  if (!Number.isFinite(rawQty) || rawQty > MAX_HOLDING_FIGURE) return fail("too-large", failureMessage("too-large"));
  const quantity = roundHoldingQuantity(rawQty);
  if (!(quantity > 0)) return fail("too-small", failureMessage("too-small"));
  return { ok: true, quantity, price, priceNzd, amountNzd: parsed.value };
}
