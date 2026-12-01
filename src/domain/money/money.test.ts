import { describe, expect, test } from "bun:test";
import { CurrencyMismatchError, InvalidMoneyError, Money } from "./money";

describe("Money", () => {
  test("serializes with fixed 2-decimal scale", () => {
    expect(Money.from("25", "BRL").toJSON()).toEqual({ amount: "25.00", currency: "BRL" });
    expect(Money.from("0.5", "BRL").toJSON()).toEqual({ amount: "0.50", currency: "BRL" });
    expect(JSON.stringify(Money.from("10.05", "USD"))).toBe('{"amount":"10.05","currency":"USD"}');
  });

  test("zero factory", () => {
    expect(Money.zero("BRL").toJSON()).toEqual({ amount: "0.00", currency: "BRL" });
    expect(Money.zero("BRL").isZero()).toBe(true);
  });

  test("adds and subtracts exactly (no float drift)", () => {
    expect(Money.from("0.10", "BRL").add(Money.from("0.20", "BRL")).toString()).toBe("0.30");
    expect(Money.from("100.00", "BRL").subtract(Money.from("25.01", "BRL")).toString()).toBe("74.99");
    expect(Money.from("99999999999999999.99", "BRL").add(Money.from("0.01", "BRL")).toString()).toBe(
      "100000000000000000.00",
    );
  });

  test("subtraction can yield a negative result", () => {
    const r = Money.from("1.00", "BRL").subtract(Money.from("1.50", "BRL"));
    expect(r.toString()).toBe("-0.50");
    expect(r.isNegative()).toBe(true);
  });

  test("compares amounts", () => {
    const a = Money.from("10", "BRL");
    const b = Money.from("10.01", "BRL");
    expect(a.compare(b)).toBe(-1);
    expect(b.compare(a)).toBe(1);
    expect(a.compare(Money.from("10.00", "BRL"))).toBe(0);
    expect(a.lessThan(b)).toBe(true);
    expect(b.greaterThan(a)).toBe(true);
    expect(a.greaterThanOrEqual(Money.from("10.0", "BRL"))).toBe(true);
    expect(a.equals(Money.from("10.00", "BRL"))).toBe(true);
    expect(a.equals(Money.from("10.00", "USD"))).toBe(false);
  });

  test.each([
    ["25", "25.00"],
    ["25.0", "25.00"],
    ["25.00", "25.00"],
  ])("from(%p) round-trips to %p", (input, expected) => {
    expect(Money.from(input, "BRL").toString()).toBe(expected);
    expect(Money.from(input, "BRL").toJSON()).toEqual({ amount: expected, currency: "BRL" });
  });

  test("negate returns the opposite amount as a new instance and leaves the original untouched", () => {
    const a = Money.from("1.50", "BRL");
    const n = a.negate();
    expect(n).not.toBe(a);
    expect(n.toString()).toBe("-1.50");
    expect(n.isNegative()).toBe(true);
    expect(n.negate().equals(a)).toBe(true);
    expect(a.toString()).toBe("1.50");
    expect(a.isNegative()).toBe(false);
  });

  test("negate of zero is zero", () => {
    const z = Money.zero("BRL").negate();
    expect(z.isZero()).toBe(true);
    expect(z.isNegative()).toBe(false);
    expect(z.toString()).toBe("0.00");
  });

  test("isPositive is true only for strictly greater than zero", () => {
    expect(Money.from("0.01", "BRL").isPositive()).toBe(true);
    expect(Money.from("25", "BRL").isPositive()).toBe(true);
    expect(Money.zero("BRL").isPositive()).toBe(false);
    expect(Money.from("0.01", "BRL").negate().isPositive()).toBe(false);
  });

  test("isLessThan compares like lessThan", () => {
    const a = Money.from("10", "BRL");
    const b = Money.from("10.01", "BRL");
    expect(a.isLessThan(b)).toBe(true);
    expect(b.isLessThan(a)).toBe(false);
    expect(a.isLessThan(Money.from("10.00", "BRL"))).toBe(false);
    expect(a.isLessThan(b)).toBe(a.lessThan(b));
  });

  test("isLessThan throws a domain error across currencies", () => {
    expect(() => Money.from("1", "BRL").isLessThan(Money.from("1", "USD"))).toThrow(CurrencyMismatchError);
  });

  test("operations across currencies throw a domain error", () => {
    const brl = Money.from("1", "BRL");
    const usd = Money.from("1", "USD");
    expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.compare(usd)).toThrow(CurrencyMismatchError);
  });

  test("operations return new instances and never mutate", () => {
    const a = Money.from("5.00", "BRL");
    const b = Money.from("1.00", "BRL");
    const sum = a.add(b);
    expect(sum).not.toBe(a);
    expect(a.subtract(Money.zero("BRL"))).not.toBe(a);
    expect(a.toString()).toBe("5.00");
    expect(b.toString()).toBe("1.00");
    expect(Object.isFrozen(a)).toBe(true);
  });

  test.each(["NaN", "Infinity", "-Infinity", "1e3", "1E2", "", " ", "1.234", "-1", "-0.01", "+1", "1.", ".5", "abc", " 1", "0x10"])(
    "rejects invalid amount %p",
    (input) => {
      expect(() => Money.from(input, "BRL")).toThrow(InvalidMoneyError);
    },
  );

  test("rejects non-string amounts", () => {
    expect(() => Money.from(10 as unknown as string, "BRL")).toThrow(InvalidMoneyError);
  });

  test.each(["", "brl", "BR", "BRLL"])("rejects invalid currency %p", (c) => {
    expect(() => Money.from("1", c)).toThrow(InvalidMoneyError);
    expect(() => Money.zero(c)).toThrow(InvalidMoneyError);
  });
});
