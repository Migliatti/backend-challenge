import { randomUUID } from 'node:crypto';
import { InvalidMoneyError, Money } from '../money/money';
import { WagerTransaction } from './wager-transaction';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry';

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpeningMovement {
  transaction: WagerTransaction;
  entry: WalletLedgerEntry;
}

export class Wallet {
  private constructor(
    readonly id: string,
    readonly playerId: string,
    readonly currency: string,
    private _balance: Money,
    private _version: number,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  /**
   * Opens a wallet at version 1. A positive initial balance yields an internal
   * OPENING transaction plus its CREDIT ledger entry (persisted atomically).
   */
  static open(p: {
    id: string;
    playerId: string;
    initialBalance: Money;
    now?: Date;
    newId?: () => string;
  }): { wallet: Wallet; opening?: OpeningMovement } {
    if (p.initialBalance.isNegative()) throw new InvalidMoneyError('Initial balance must be non-negative');
    const now = p.now ?? new Date();
    const newId = p.newId ?? randomUUID;
    const wallet = new Wallet(p.id, p.playerId, p.initialBalance.currency, p.initialBalance, 1, now, now);
    if (p.initialBalance.isZero()) return { wallet };

    const transaction = WagerTransaction.opening({
      id: newId(), walletId: p.id, playerId: p.playerId, money: p.initialBalance, at: now,
    });
    const entry = WalletLedgerEntry.create({
      id: newId(),
      walletId: p.id,
      transactionId: transaction.id,
      direction: LedgerDirection.Credit,
      money: p.initialBalance,
      balanceBefore: Money.zero(wallet.currency),
      balanceAfter: p.initialBalance,
      createdAt: now,
    });
    return { wallet, opening: { transaction, entry } };
  }

  /** Reconstruction from persistence; does not revalidate transitions. */
  static rehydrate(s: WalletState): Wallet {
    return new Wallet(s.id, s.playerId, s.currency, s.balance, s.version, s.createdAt, s.updatedAt);
  }

  /** Applies a movement to the materialized balance and bumps the version. */
  applyMovement(direction: LedgerDirection, money: Money, at: Date): { before: Money; after: Money } {
    const before = this._balance;
    const after = direction === LedgerDirection.Credit ? before.add(money) : before.subtract(money);
    if (after.isNegative()) throw new InvalidMoneyError('Wallet balance cannot go negative');
    this._balance = after;
    this._version += 1;
    this._updatedAt = at;
    return { before, after };
  }

  get balance(): Money {
    return this._balance;
  }
  get version(): number {
    return this._version;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }
}
