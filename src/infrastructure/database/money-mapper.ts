import { Money } from '../../domain/money/money';

/**
 * Money <-> integer cents for the bigint *_cents columns. The schema stores cents, not
 * NUMERIC, so every writer and reader goes through these two functions. Lives in
 * infrastructure: the domain never sees a cents representation.
 */

/** Money -> decimal string of its cents (bigint-safe SQL parameter). */
export const toCents = (m: Money): string => m.toString().replace('.', '');

/** Integer cents (bigint column value, string or number) -> Money in `currency`. */
export const fromCents = (cents: string | number | bigint, currency: string): Money => {
  const c = BigInt(cents);
  return Money.from(`${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`, currency);
};
