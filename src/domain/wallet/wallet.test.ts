import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { LedgerDirection, UnbalancedLedgerEntryError, WalletLedgerEntry } from './wallet-ledger-entry';
import { Wallet } from './wallet';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from './wager-transaction';

const brl = (a: string) => Money.from(a, 'BRL');
const at = new Date('2026-01-01T00:00:00Z');
const base = { id: 'e1', walletId: 'w1', transactionId: 't1', createdAt: at };

describe('WalletLedgerEntry.create', () => {
  test('accepts a credit where before + money == after', () => {
    const e = WalletLedgerEntry.create({
      ...base, direction: LedgerDirection.Credit,
      money: brl('10.00'), balanceBefore: brl('5.00'), balanceAfter: brl('15.00'),
    });
    expect(e.isBalanced()).toBe(true);
  });

  test('accepts a debit where before - money == after', () => {
    const e = WalletLedgerEntry.create({
      ...base, direction: LedgerDirection.Debit,
      money: brl('3.50'), balanceBefore: brl('5.00'), balanceAfter: brl('1.50'),
    });
    expect(e.balanceAfter.toString()).toBe('1.50');
  });

  test('rejects unbalanced arithmetic', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base, direction: LedgerDirection.Credit,
        money: brl('10.00'), balanceBefore: brl('5.00'), balanceAfter: brl('14.99'),
      }),
    ).toThrow(UnbalancedLedgerEntryError);
  });

  test('rejects zero money', () => {
    expect(() =>
      WalletLedgerEntry.create({
        ...base, direction: LedgerDirection.Credit,
        money: brl('0'), balanceBefore: brl('5.00'), balanceAfter: brl('5.00'),
      }),
    ).toThrow();
  });
});

describe('Wallet.open', () => {
  test('starts at version 1 with a processed OPENING transaction and CREDIT entry', () => {
    const { wallet, opening } = Wallet.open({ id: 'w1', playerId: 'p1', initialBalance: brl('1000.00'), now: at });
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toString()).toBe('1000.00');
    expect(wallet.currency).toBe('BRL');
    expect(opening?.transaction.kind).toBe(WagerTransactionKind.Opening);
    expect(opening?.transaction.status).toBe(WagerTransactionStatus.Processed);
    expect(opening?.entry.direction).toBe(LedgerDirection.Credit);
    expect(opening?.entry.balanceBefore.toString()).toBe('0.00');
    expect(opening?.entry.balanceAfter.toString()).toBe('1000.00');
  });

  test('zero initial balance produces no opening movement', () => {
    const { wallet, opening } = Wallet.open({ id: 'w1', playerId: 'p1', initialBalance: brl('0.00'), now: at });
    expect(wallet.version).toBe(1);
    expect(opening).toBeUndefined();
  });

  test('WagerTransaction.create refuses kind OPENING', () => {
    expect(() =>
      WagerTransaction.create({
        id: 't', providerId: 'p', externalTransactionId: 'x', idempotencyKey: 'k', payloadHash: 'h',
        walletId: 'w', playerId: 'p1', roundId: 'r', gameId: 'g', kind: WagerTransactionKind.Opening,
        money: brl('1.00'), createdAt: at,
      }),
    ).toThrow();
  });
});
