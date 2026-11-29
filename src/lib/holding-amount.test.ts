import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AMOUNT_NO_PRICE_NOTE, quantityEntryFromCashAmount } from "@/lib/holding-amount";

/** The ledger's existing quantity rounding: round(quantity, 6), half-up. */
function ledgerQuantity(n: number): number {
  const f = 10 ** 6;
  return Math.round((n + Number.EPSILON) * f) / f;
}

describe("cash amount to holding quantity", () => {
  it("rejects a zero amount", () => {
    for (const amount of ["0", "0.00", "0.000", "+0", " 0 "]) {
      const result = quantityEntryFromCashAmount({
        amount,
        price: 10,
        currency: "NZD",
        assetType: "stock",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("zero");
        expect(result.message).toMatch(/greater than zero/i);
      }
    }
  });

  it("rejects a negative amount", () => {
    for (const amount of ["-1", "-0.01", "-100", " -25 "]) {
      const result = quantityEntryFromCashAmount({
        amount,
        price: 10,
        currency: "NZD",
        assetType: "crypto",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("negative");
        expect(result.message).toMatch(/negative/i);
      }
    }
  });

  it("rejects a very large amount", () => {
    const huge = quantityEntryFromCashAmount({
      amount: "10000000000000",
      price: 1,
      currency: "NZD",
      assetType: "stock",
    });
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.code).toBe("too-large");

    const overflow = quantityEntryFromCashAmount({
      amount: `1${"0".repeat(400)}`,
      price: 1,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.code).toBe("too-large");

    const tinyPrice = quantityEntryFromCashAmount({
      amount: "1000000000",
      price: 1e-18,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(tinyPrice.ok).toBe(false);
    if (!tinyPrice.ok) expect(tinyPrice.code).toBe("too-large");
  });

  it("rejects a non-numeric amount", () => {
    for (const amount of ["", "   ", "abc", "12abc", "1.2.3", "1e6", "--1", "NaN", "Infinity"]) {
      const result = quantityEntryFromCashAmount({
        amount,
        price: 10,
        currency: "NZD",
        assetType: "stock",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("non-numeric");
        expect(result.message).toMatch(/number/i);
      }
    }
  });

  it("rejects amount mode when there is no current price", () => {
    const cases = [
      { price: null, currency: "NZD" as const, fxRate: 1 },
      { price: undefined, currency: "NZD" as const, fxRate: 1 },
      { price: 0, currency: "NZD" as const, fxRate: 1 },
      { price: -4, currency: "NZD" as const, fxRate: 1 },
      { price: Number.NaN, currency: "NZD" as const, fxRate: 1 },
      { price: Number.POSITIVE_INFINITY, currency: "NZD" as const, fxRate: 1 },
      { price: 100, currency: "USD" as const, fxRate: null },
      { price: 100, currency: "USD" as const, fxRate: 0 },
      { price: 100, currency: "AUD" as const, fxRate: Number.NaN },
    ];
    for (const input of cases) {
      const result = quantityEntryFromCashAmount({
        amount: "100",
        price: input.price,
        currency: input.currency,
        fxRate: input.fxRate,
        assetType: "stock",
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("no-price");
        expect(result.message).toBe(AMOUNT_NO_PRICE_NOTE);
      }
    }

    const nzd = quantityEntryFromCashAmount({
      amount: "80",
      price: 8,
      currency: "NZD",
      fxRate: 0,
      assetType: "stock",
    });
    expect(nzd).toEqual({ ok: true, quantity: 10, price: 8, priceNzd: 8, amountNzd: 80 });
  });

  it("divides the NZD amount by the current NZD price", () => {
    expect(
      quantityEntryFromCashAmount({
        amount: "1000",
        price: 8,
        currency: "NZD",
        assetType: "stock",
      })
    ).toEqual({ ok: true, quantity: 125, price: 8, priceNzd: 8, amountNzd: 1000 });

    expect(
      quantityEntryFromCashAmount({
        amount: "NZ$1,000.00",
        price: 10,
        currency: "NZD",
        assetType: "stock",
      })
    ).toMatchObject({ ok: true, quantity: 100, price: 10 });

    expect(
      quantityEntryFromCashAmount({
        amount: "170",
        price: 100,
        currency: "USD",
        fxRate: 1.7,
        assetType: "crypto",
      })
    ).toEqual({ ok: true, quantity: 1, price: 100, priceNzd: 170, amountNzd: 170 });

    expect(
      quantityEntryFromCashAmount({
        amount: "110",
        price: 10,
        currency: "AUD",
        fxRate: 1.1,
        assetType: "stock",
      })
    ).toEqual({ ok: true, quantity: 10, price: 10, priceNzd: 11, amountNzd: 110 });
  });

  it("rounds shares and crypto to the ledger's 6 decimal places", () => {
    const crypto = quantityEntryFromCashAmount({
      amount: "1",
      price: 3,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(crypto.ok).toBe(true);
    if (crypto.ok) {
      expect(crypto.quantity).toBe(ledgerQuantity(1 / 3));
      expect(crypto.quantity).toBe(0.333333);
    }

    const twoThirds = quantityEntryFromCashAmount({
      amount: "2",
      price: 3,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(twoThirds.ok).toBe(true);
    if (twoThirds.ok) expect(twoThirds.quantity).toBe(ledgerQuantity(2 / 3));
    if (twoThirds.ok) expect(twoThirds.quantity).toBe(0.666667);

    const shares = quantityEntryFromCashAmount({
      amount: "1",
      price: 3,
      currency: "NZD",
      assetType: "stock",
    });
    expect(shares.ok).toBe(true);
    if (shares.ok) {
      expect(shares.quantity).toBe(ledgerQuantity(1 / 3));
      expect(shares.quantity).toBe(0.333333);
    }

    const shareTwoThirds = quantityEntryFromCashAmount({
      amount: "2",
      price: 3,
      currency: "NZD",
      assetType: "stock",
    });
    expect(shareTwoThirds.ok).toBe(true);
    if (shareTwoThirds.ok) expect(shareTwoThirds.quantity).toBe(0.666667);

    const dust = quantityEntryFromCashAmount({
      amount: "0.01",
      price: 1e12,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(dust.ok).toBe(false);
    if (!dust.ok) expect(dust.code).toBe("too-small");
  });

  it("submits the quantity the existing server path saves, round(quantity, 6)", () => {
    const booked = quantityEntryFromCashAmount({
      amount: "1",
      price: 3,
      currency: "NZD",
      assetType: "crypto",
    });
    expect(booked.ok).toBe(true);
    if (!booked.ok) return;
    const raw = booked.amountNzd / booked.priceNzd;
    expect(raw).not.toBe(ledgerQuantity(raw));
    expect(booked.quantity).toBe(ledgerQuantity(raw));
    expect(booked.quantity).toBe(0.333333);

    const panel = readFileSync("src/components/dashboard/RecordTransactionPanel.tsx", "utf8");
    expect(panel).toContain("const quantityForBook = cashSizing ? (cashSizing.ok ? cashSizing.quantity : 0) : Number(quantity) || 0");
    expect(panel).toContain("quantity: cashOnly ? 0 : quantityForBook");
    expect(panel).toContain("payload.quantity = preview.quantity");
    expect(readFileSync("src/lib/transactions.ts", "utf8")).toContain("quantity: round(quantity, 6)");
    expect(readFileSync("src/lib/transactions.ts", "utf8")).not.toContain("roundHoldingQuantity");
    expect(readFileSync("src/lib/paper-cash.ts", "utf8")).not.toContain("holding-amount");
  });

  it("returns a quantity entry with the same fields a typed quantity would save", () => {
    const result = quantityEntryFromCashAmount({
      amount: "250",
      price: 2.5,
      currency: "NZD",
      assetType: "stock",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const saved = { quantity: result.quantity, price: result.price };
    expect(saved).toEqual({ quantity: 100, price: 2.5 });
    expect(saved).not.toHaveProperty("amount");
    expect(saved).not.toHaveProperty("amount_nzd");
    expect(saved).not.toHaveProperty("notional_native");
    expect(saved).not.toHaveProperty("order_sizing");
  });

  it("wires amount mode into the add-holding form and keeps the saved quantity field", () => {
    const panel = readFileSync("src/components/dashboard/RecordTransactionPanel.tsx", "utf8");
    expect(panel).toContain("quantityEntryFromCashAmount");
    expect(panel).toContain("Amount (NZD)");
    expect(panel).toContain("AMOUNT_NO_PRICE_NOTE");
    expect(panel).toContain("payload.quantity = preview.quantity");
    expect(panel).not.toContain("payload.order_sizing");
    expect(panel).not.toContain("notional_native");
    expect(readFileSync("src/lib/transactions.ts", "utf8")).not.toContain("holding-amount");
    expect(readFileSync("src/lib/paper-cash.ts", "utf8")).not.toContain("holding-amount");
  });
});
