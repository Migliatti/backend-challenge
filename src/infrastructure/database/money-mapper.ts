import { InvalidMoneyError, Money } from '../../domain/money/money';

/**
 * Money <-> integer cents for the bigint *_cents columns. The schema stores cents, not
 * NUMERIC, so every writer and reader goes through these two functions. Lives in
 * infrastructure: the domain never sees a cents representation.
 */

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Money -> decimal string of its cents (bigint-safe SQL parameter). Throws InvalidMoneyError
 * when the cents do not fit a signed 64-bit column, instead of letting Postgres overflow.
 */
export const toCents = (m: Money): string => {
  const units = m.toMinorUnits();
  if (units > INT64_MAX || units < INT64_MIN) {
    throw new InvalidMoneyError(`Amount ${m.toString()} ${m.currency} is outside the signed 64-bit cents range`);
  }
  return units.toString();
};

/** Integer cents (bigint column value, string or number) -> Money in `currency`. */
export const fromCents = (cents: string | number | bigint, currency: string): Money =>
  Money.fromMinorUnits(BigInt(cents), currency);
