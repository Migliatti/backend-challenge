import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import { WagerTransaction, WagerTransactionKind as K, WagerTransactionStatus as S } from '../wallet/wager-transaction';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { FailureCode } from './failure-code';
import { applyTransaction } from './apply-transaction';

const brl = (a: string) => Money.from(a, 'BRL');
const at = new Date('2026-01-01T00:00:00Z');
const wallet = (bal: string) =>
  Wallet.rehydrate({ id: 'w1', playerId: 'p1', currency: 'BRL', balance: brl(bal), version: 3, createdAt: at, updatedAt: at });
type Over = Partial<{ money: Money; playerId: string; walletId: string; roundId: string; providerId: string; status: S }>;
const ref = (kind: K, o: Over = {}) =>
  WagerTransaction.rehydrate({
    id: 'ref1', providerId: o.providerId ?? 'prov', externalTransactionId: 'x0', idempotencyKey: 'k0', payloadHash: 'h0',
    walletId: o.walletId ?? 'w1', playerId: o.playerId ?? 'p1', roundId: o.roundId ?? 'r', gameId: 'g', kind,
    money: o.money ?? brl('40.00'), createdAt: at, status: o.status ?? S.Processed,
  });
const rev = (kind: K, money = brl('40.00'), playerId = 'p1') =>
  WagerTransaction.create({
    id: 't1', providerId: 'prov', externalTransactionId: 'x1', idempotencyKey: 'k', payloadHash: 'h',
    walletId: 'w1', playerId, roundId: 'r', gameId: 'g', kind, money, referenceExternalTransactionId: 'x0',
    createdAt: at,
  });
const run = (w: Wallet, t: WagerTransaction, r?: WagerTransaction, alreadyReversed = false) =>
  applyTransaction(w, t, { at, newId: () => 'e1', reference: r, alreadyReversed });

describe('REFUND', () => {
  test('credits a PROCESSED BET and links the reference', () => {
    const w = wallet('10.00');
    const t = rev(K.Refund);
    const { entry } = run(w, t, ref(K.Bet));
    expect([entry?.direction, w.balance.toString(), t.status, t.referenceTransactionId])
      .toEqual([LedgerDirection.Credit, '50.00', S.Processed, 'ref1']);
  });
  test('rejects non-BET reference, partial amount, already reversed, and unprocessed reference', () => {
    const cases: [WagerTransaction, WagerTransaction, boolean, FailureCode][] = [
      [rev(K.Refund), ref(K.Win), false, FailureCode.ReferenceKindInvalid],
      [rev(K.Refund, brl('10.00')), ref(K.Bet), false, FailureCode.AmountMismatch],
      [rev(K.Refund), ref(K.Bet), true, FailureCode.ReferenceAlreadyReversed],
      [rev(K.Refund), ref(K.Bet, { status: S.Rejected }), false, FailureCode.ReferenceKindInvalid],
    ];
    for (const [t, r, already, code] of cases) {
      const w = wallet('10.00');
      expect(run(w, t, r, already).entry).toBeUndefined();
      expect([t.status, t.failureCode, w.version]).toEqual([S.Rejected, code, 3]);
    }
  });
  test('rejects reference from another provider/player/wallet/round and currency conflict', () => {
    const overs: [Over, FailureCode][] = [
      [{ providerId: 'other' }, FailureCode.ReferenceMismatch],
      [{ playerId: 'p2' }, FailureCode.ReferenceMismatch],
      [{ walletId: 'w2' }, FailureCode.ReferenceMismatch],
      [{ roundId: 'r2' }, FailureCode.ReferenceMismatch],
      [{ money: Money.from('40.00', 'USD') }, FailureCode.ReferenceMismatch],
    ];
    for (const [o, code] of overs) {
      const t = rev(K.Refund);
      run(wallet('10.00'), t, ref(K.Bet, o));
      expect(t.failureCode).toBe(code);
    }
  });
});

describe('ROLLBACK', () => {
  test('inverts BET (credit), WIN and REFUND (debit)', () => {
    for (const [k, dir, bal] of [[K.Bet, LedgerDirection.Credit, '140.00'], [K.Win, LedgerDirection.Debit, '60.00'],
      [K.Refund, LedgerDirection.Debit, '60.00']] as const) {
      const w = wallet('100.00');
      const t = rev(K.Rollback);
      expect(run(w, t, ref(k)).entry?.direction).toBe(dir);
      expect([w.balance.toString(), t.status]).toEqual([bal, S.Processed]);
    }
  });
  test('rejects LOSS reference', () => {
    const t = rev(K.Rollback);
    run(wallet('100.00'), t, ref(K.Loss));
    expect(t.failureCode).toBe(FailureCode.ReferenceKindInvalid);
  });
  test('negative balance rejected with a code distinct from BET insufficient funds', () => {
    const w = wallet('5.00');
    const t = rev(K.Rollback);
    expect(run(w, t, ref(K.Win)).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString()]).toEqual([S.Rejected, FailureCode.ReversalWouldOverdraw, '5.00']);
    expect(FailureCode.ReversalWouldOverdraw).not.toBe(FailureCode.InsufficientFunds);
  });
  test('ROLLBACK of a ROLLBACK is REFERENCE_KIND_INVALID, no balance change', () => {
    const w = wallet('100.00');
    const t = rev(K.Rollback);
    expect(run(w, t, ref(K.Rollback)).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString(), w.version]).toEqual([S.Rejected, FailureCode.ReferenceKindInvalid, '100.00', 3]);
  });
  test('ROLLBACK of a REFUND that would overdraw is REVERSAL_WOULD_OVERDRAW', () => {
    const w = wallet('5.00');
    const t = rev(K.Rollback);
    expect(run(w, t, ref(K.Refund)).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString()]).toEqual([S.Rejected, FailureCode.ReversalWouldOverdraw, '5.00']);
  });
  test('BET already reversed by any kind cannot be ROLLBACK-ed: REFERENCE_ALREADY_REVERSED', () => {
    const w = wallet('100.00');
    const t = rev(K.Rollback);
    expect(run(w, t, ref(K.Bet), true).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString(), w.version]).toEqual([S.Rejected, FailureCode.ReferenceAlreadyReversed, '100.00', 3]);
  });
});

describe('REFUND / ROLLBACK without a reference yet', () => {
  test.each([K.Refund, K.Rollback])('%s by a non-owner player is WALLET_NOT_FOUND, not PENDING_REFERENCE', (kind) => {
    const w = wallet('10.00');
    const t = rev(kind, brl('40.00'), 'p2');
    expect(run(w, t).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString(), w.version])
      .toEqual([S.Rejected, FailureCode.WalletNotFound, '10.00', 3]);
  });
  test.each([K.Refund, K.Rollback])('%s in another currency is CURRENCY_MISMATCH, not PENDING_REFERENCE', (kind) => {
    const w = wallet('10.00');
    const t = rev(kind, Money.from('40.00', 'USD'));
    expect(run(w, t).entry).toBeUndefined();
    expect([t.status, t.failureCode, w.balance.toString(), w.version])
      .toEqual([S.Rejected, FailureCode.CurrencyMismatch, '10.00', 3]);
  });
  test.each([K.Refund, K.Rollback])('%s of the owner in the wallet currency stays PENDING_REFERENCE', (kind) => {
    const w = wallet('10.00');
    const t = rev(kind);
    expect(run(w, t).entry).toBeUndefined();
    expect([t.status, w.version]).toEqual([S.PendingReference, 3]);
  });
});
