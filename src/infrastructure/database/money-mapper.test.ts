import { describe, expect, test } from "bun:test";
import { InvalidMoneyError, Money } from "../../domain/money/money";
import { fromCents, toCents } from "./money-mapper";

const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

describe("money-mapper", () => {
  test("toCents writes the integer cents as a string", () => {
    expect(toCents(Money.from("25", "BRL"))).toBe("2500");
    expect(toCents(Money.from("0.05", "BRL"))).toBe("5");
    expect(toCents(Money.zero("BRL"))).toBe("0");
  });

  test("toCents writes negative cents with a sign", () => {
    expect(toCents(Money.fromMinorUnits(-150n, "BRL"))).toBe("-150");
    expect(toCents(Money.fromMinorUnits(-5n, "BRL"))).toBe("-5");
  });

  test("fromCents reads negative cents exactly", () => {
    expect(fromCents("-150", "BRL").toString()).toBe("-1.50");
    expect(fromCents(-5, "BRL").toString()).toBe("-0.05");
    expect(fromCents(-1n, "BRL").toMinorUnits()).toBe(-1n);
  });

  test.each([-150n, -5n, -1n, 0n, 1n, 150n])("cents %p round-trip through toCents/fromCents", (units) => {
    const money = Money.fromMinorUnits(units, "BRL");
    const back = fromCents(toCents(money), "BRL");
    expect(back.equals(money)).toBe(true);
    expect(back.toMinorUnits()).toBe(units);
  });

  test("the signed 64-bit bounds are accepted", () => {
    expect(toCents(Money.fromMinorUnits(INT64_MAX, "BRL"))).toBe(INT64_MAX.toString());
    expect(toCents(Money.fromMinorUnits(INT64_MIN, "BRL"))).toBe(INT64_MIN.toString());
    expect(fromCents(INT64_MAX.toString(), "BRL").toMinorUnits()).toBe(INT64_MAX);
    expect(fromCents(INT64_MIN.toString(), "BRL").toMinorUnits()).toBe(INT64_MIN);
  });

  test("toCents throws InvalidMoneyError when the amount overflows signed int64 (positive)", () => {
    const tooBig = Money.fromMinorUnits(INT64_MAX + 1n, "BRL");
    expect(() => toCents(tooBig)).toThrow(InvalidMoneyError);
    expect(() => toCents(tooBig)).toThrow(/signed 64-bit/);
  });

  test("toCents throws InvalidMoneyError when the amount overflows signed int64 (negative)", () => {
    const tooSmall = Money.fromMinorUnits(INT64_MIN - 1n, "BRL");
    expect(() => toCents(tooSmall)).toThrow(InvalidMoneyError);
  });

  test("toCents rejects a decimal amount just above the int64 maximum", () => {
    expect(() => toCents(Money.from("92233720368547758.08", "BRL"))).toThrow(InvalidMoneyError);
  });
});
