import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../wallet/wager-transaction';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';
import { applyTransaction } from './apply-transaction';

const brl = (a: string) => Money.from(a, 'BRL');
const at = new Date('2026-01-01T00:00:00Z');
const wallet = (bal: string) =>
  Wallet.rehydrate({ id: 'w1', playerId: 'p1', currency: 'BRL', balance: brl(bal), version: 3, createdAt: at, updatedAt: at });
const tx = (kind: WagerTransactionKind, money = brl('40.00'), playerId = 'p1') =>
  WagerTransaction.create({
    id: 't1', providerId: 'prov', externalTransactionId: 'x1', idempotencyKey: 'k', payloadHash: 'h',
    walletId: 'w1', playerId, roundId: 'r', gameId: 'g', kind, money, createdAt: at,
  });

describe('applyTransaction WIN', () => {
  test('credits exactly once and bumps version', () => {
    const w = wallet('10.00');
    const t = tx(WagerTransactionKind.Win);
    const { entry } = applyTransaction(w, t, { at, newId: () => 'e1' });
    expect(entry?.direction).toBe(LedgerDirection.Credit);
    expect([entry?.balanceBefore.toString(), entry?.balanceAfter.toString()]).toEqual(['10.00', '50.00']);
    expect([w.balance.toString(), w.version, t.status]).toEqual(['50.00', 4, WagerTransactionStatus.Processed]);
  });
  test('rejects currency and player mismatches without moving balance', () => {
    const w = wallet('10.00');
    const t = tx(WagerTransactionKind.Win, Money.from('1.00', 'USD'));
    expect(applyTransaction(w, t, { at }).entry).toBeUndefined();
    expect([t.failureCode, w.version]).toEqual([FailureCode.CurrencyMismatch, 3]);
    const t2 = tx(WagerTransactionKind.Win, brl('1.00'), 'other');
    applyTransaction(w, t2, { at });
    expect(t2.failureCode).toBe(FailureCode.PlayerWalletMismatch);
  });
});

describe('applyTransaction LOSS', () => {
  test('processes without balance, version or ledger change', () => {
    const w = wallet('10.00');
    const t = tx(WagerTransactionKind.Loss);
    expect(applyTransaction(w, t, { at }).entry).toBeUndefined();
    expect([w.balance.toString(), w.version, t.status]).toEqual(['10.00', 3, WagerTransactionStatus.Processed]);
  });
  test('BET still debits through the dispatcher', () => {
    const w = wallet('50.00');
    expect(applyTransaction(w, tx(WagerTransactionKind.Bet), { at }).entry?.direction).toBe(LedgerDirection.Debit);
  });
});
