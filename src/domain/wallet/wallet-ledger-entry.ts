import { Money } from '../money/money';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export class UnbalancedLedgerEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnbalancedLedgerEntryError';
  }
}

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

export type CreateLedgerEntryProps = LedgerEntryState;

/** Immutable ledger line: no mutable fields, no transitions. */
export class WalletLedgerEntry {
  private constructor(
    readonly id: string,
    readonly walletId: string,
    readonly transactionId: string,
    readonly direction: LedgerDirection,
    readonly money: Money,
    readonly balanceBefore: Money,
    readonly balanceAfter: Money,
    readonly createdAt: Date,
  ) {
    Object.freeze(this);
  }

  /** Validates money > 0, balances >= 0 and before ± money == after. */
  static create(p: CreateLedgerEntryProps): WalletLedgerEntry {
    const zero = Money.zero(p.money.currency);
    if (!p.money.greaterThan(zero)) throw new UnbalancedLedgerEntryError('Ledger money must be positive');
    if (p.balanceBefore.isNegative() || p.balanceAfter.isNegative())
      throw new UnbalancedLedgerEntryError('Ledger balances must be non-negative');
    const entry = WalletLedgerEntry.rehydrate(p);
    if (!entry.isBalanced())
      throw new UnbalancedLedgerEntryError(
        `${p.balanceBefore} ${p.direction} ${p.money} != ${p.balanceAfter}`,
      );
    return entry;
  }

  static rehydrate(s: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      s.id, s.walletId, s.transactionId, s.direction, s.money, s.balanceBefore, s.balanceAfter, s.createdAt,
    );
  }

  isBalanced(): boolean {
    const expected =
      this.direction === LedgerDirection.Credit
        ? this.balanceBefore.add(this.money)
        : this.balanceBefore.subtract(this.money);
    return expected.equals(this.balanceAfter);
  }
}
