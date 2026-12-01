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
    expect(t2.failureCode).toBe(FailureCode.WalletNotFound);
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

describe('applyTransaction WIN with reference (a BET of the same Round)', () => {
  type Over = Partial<{ providerId: string; playerId: string; roundId: string; kind: WagerTransactionKind; status: WagerTransactionStatus }>;
  const bet = (o: Over = {}) =>
    WagerTransaction.rehydrate({
      id: 'ref1', providerId: o.providerId ?? 'prov', externalTransactionId: 'x0', idempotencyKey: 'k0', payloadHash: 'h0',
      walletId: 'w1', playerId: o.playerId ?? 'p1', roundId: o.roundId ?? 'r', gameId: 'g',
      kind: o.kind ?? WagerTransactionKind.Bet, money: brl('40.00'), createdAt: at,
      status: o.status ?? WagerTransactionStatus.Processed,
    });
  const winWithRef = () =>
    WagerTransaction.create({
      id: 't1', providerId: 'prov', externalTransactionId: 'x1', idempotencyKey: 'k', payloadHash: 'h', walletId: 'w1',
      playerId: 'p1', roundId: 'r', gameId: 'g', kind: WagerTransactionKind.Win, money: brl('60.00'),
      referenceExternalTransactionId: 'x0', createdAt: at,
    });

  test('credits once and links a PROCESSED BET of the same Round', () => {
    const w = wallet('10.00');
    const t = winWithRef();
    const { entry } = applyTransaction(w, t, { at, newId: () => 'e1', reference: bet() });
    expect(entry?.direction).toBe(LedgerDirection.Credit);
    expect([w.balance.toString(), w.version, t.status, t.referenceTransactionId])
      .toEqual(['70.00', 4, WagerTransactionStatus.Processed, 'ref1']);
  });
  test('missing reference becomes PENDING_REFERENCE without moving the balance', () => {
    const w = wallet('10.00');
    const t = winWithRef();
    expect(applyTransaction(w, t, { at }).entry).toBeUndefined();
    expect([w.balance.toString(), w.version, t.status]).toEqual(['10.00', 3, WagerTransactionStatus.PendingReference]);
  });
  test('reference that is not a BET is REFERENCE_KIND_INVALID', () => {
    const w = wallet('10.00');
    const t = winWithRef();
    applyTransaction(w, t, { at, reference: bet({ kind: WagerTransactionKind.Win }) });
    expect([t.status, t.failureCode, w.version]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InvalidReferenceKind, 3]);
  });
  test('reference that is not PROCESSED is REFERENCE_KIND_INVALID', () => {
    const w = wallet('10.00');
    const t = winWithRef();
    applyTransaction(w, t, { at, reference: bet({ status: WagerTransactionStatus.Rejected }) });
    expect([t.status, t.failureCode, w.version]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InvalidReferenceKind, 3]);
  });
  test('reference from another Round, player or provider is REFERENCE_MISMATCH', () => {
    const overs: Over[] = [{ roundId: 'r2' }, { playerId: 'p2' }, { providerId: 'other' }];
    for (const o of overs) {
      const w = wallet('10.00');
      const t = winWithRef();
      applyTransaction(w, t, { at, reference: bet(o) });
      expect([t.status, t.failureCode, w.balance.toString()]).toEqual([WagerTransactionStatus.Rejected, FailureCode.ReferenceMismatch, '10.00']);
    }
  });
});
