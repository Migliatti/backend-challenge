export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidMoneyError";
  }
}

export class CurrencyMismatchError extends Error {
  constructor(a: string, b: string) {
    super(`Currency mismatch: ${a} vs ${b}`);
    this.name = "CurrencyMismatchError";
  }
}

export interface MoneyJSON {
  amount: string;
  currency: string;
}

const AMOUNT_RE = /^(\d+)(?:\.(\d{1,2}))?$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

/** Immutable money amount stored as integer cents (bigint), scale fixed at 2. */
export class Money {
  private constructor(
    private readonly cents: bigint,
    readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /** Parses a non-negative decimal string with at most 2 decimal places. */
  static from(amount: string, currency: string): Money {
    if (typeof amount !== "string") throw new InvalidMoneyError("Amount must be a string");
    const m = AMOUNT_RE.exec(amount);
    if (!m) throw new InvalidMoneyError(`Invalid amount: "${amount}"`);
    const frac = (m[2] ?? "").padEnd(2, "0");
    return new Money(BigInt(m[1]!) * 100n + BigInt(frac), Money.checkCurrency(currency));
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.checkCurrency(currency));
  }

  /** Builds an amount from integer minor units (cents). Negative values are allowed. */
  static fromMinorUnits(units: bigint, currency: string): Money {
    return new Money(units, Money.checkCurrency(currency));
  }

  /** Integer minor units (cents) of this amount; negative when the amount is negative. */
  toMinorUnits(): bigint {
    return this.cents;
  }

  private static checkCurrency(currency: string): string {
    if (!CURRENCY_RE.test(currency)) throw new InvalidMoneyError(`Invalid currency: "${currency}"`);
    return currency;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents + other.cents, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.cents - other.cents, this.currency);
  }

  compare(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);
    return this.cents < other.cents ? -1 : this.cents > other.cents ? 1 : 0;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.cents === other.cents;
  }

  greaterThan(other: Money): boolean {
    return this.compare(other) === 1;
  }

  greaterThanOrEqual(other: Money): boolean {
    return this.compare(other) >= 0;
  }

  isLessThan(other: Money): boolean {
    return this.compare(other) === -1;
  }

  negate(): Money {
    return new Money(-this.cents, this.currency);
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  toString(): string {
    const neg = this.cents < 0n;
    const abs = neg ? -this.cents : this.cents;
    const whole = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, "0");
    return `${neg ? "-" : ""}${whole}.${frac}`;
  }

  toJSON(): MoneyJSON {
    return { amount: this.toString(), currency: this.currency };
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) throw new CurrencyMismatchError(this.currency, other.currency);
  }
}
