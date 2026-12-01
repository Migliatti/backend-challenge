import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { Wallet } from '../wallet/wallet';
import {
  InvalidTransactionStateError, WagerTransaction, WagerTransactionKind, WagerTransactionStatus,
  type CreateWagerTransactionProps,
} from '../wallet/wager-transaction';
import { LedgerDirection } from '../wallet/wallet-ledger-entry';
import { canonicalJson, payloadHash } from './payload-hash';
import { FailureCode, httpStatusForFailure } from './failure-code';
import { applyBet } from './apply-bet';

const brl = (a: string) => Money.from(a, 'BRL');
const at = new Date('2026-01-01T00:00:00Z');
const wallet = (bal: string) =>
  Wallet.rehydrate({ id: 'w1', playerId: 'p1', currency: 'BRL', balance: brl(bal), version: 1, createdAt: at, updatedAt: at });
const bet = (amount: string, extra: Partial<CreateWagerTransactionProps> = {}) =>
  WagerTransaction.create({
    id: 't1', providerId: 'prov', externalTransactionId: 'x1', idempotencyKey: 'prov:x1', payloadHash: 'h1',
    walletId: 'w1', playerId: 'p1', roundId: 'r', gameId: 'g', kind: WagerTransactionKind.Bet, money: brl(amount),
    createdAt: at, ...extra,
  });

describe('payloadHash', () => {
  test('canonical JSON sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: 'x', c: undefined, b: null } })).toBe('{"a":{"b":null,"d":"x"},"b":1}');
  });
  test('key order does not change the hash; a field change does', () => {
    const a = payloadHash({ kind: 'BET', money: { amount: '1.00', currency: 'BRL' } });
    expect(payloadHash({ money: { currency: 'BRL', amount: '1.00' }, kind: 'BET' })).toBe(a);
    expect(payloadHash({ kind: 'BET', money: { amount: '1.01', currency: 'BRL' } })).not.toBe(a);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('WagerTransaction transitions', () => {
  test('PENDING -> PROCESSED is terminal', () => {
    const t = bet('1.00');
    expect(t.status).toBe(WagerTransactionStatus.Pending);
    expect(t.isTerminal()).toBe(false);
    t.markProcessed(undefined, at);
    expect(t.status).toBe(WagerTransactionStatus.Processed);
    expect(t.processedAt).toEqual(at);
    expect(t.isTerminal()).toBe(true);
    expect(() => t.reject(FailureCode.InsufficientFunds)).toThrow(InvalidTransactionStateError);
  });
  test('reject and fail set failureCode and are terminal', () => {
    const r = bet('1.00');
    r.reject(FailureCode.InsufficientFunds, at);
    expect([r.status, r.failureCode]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InsufficientFunds]);
    expect(() => r.markProcessed(undefined, at)).toThrow(InvalidTransactionStateError);
    const f = bet('1.00');
    f.fail(FailureCode.PermanentProcessingError, at);
    expect(f.status).toBe(WagerTransactionStatus.Failed);
    expect(() => f.fail(FailureCode.PermanentProcessingError)).toThrow(InvalidTransactionStateError);
  });
  test('matchesPayload compares hashes', () => {
    expect(bet('1.00').matchesPayload('h1')).toBe(true);
    expect(bet('1.00').matchesPayload('h2')).toBe(false);
  });
});

describe('applyBet', () => {
  test('debits wallet and produces a DEBIT entry', () => {
    const w = wallet('10.00');
    const t = bet('2.50');
    const out = applyBet(w, t, { at, newId: () => 'e1' });
    expect(t.status).toBe(WagerTransactionStatus.Processed);
    expect(out.entry?.direction).toBe(LedgerDirection.Debit);
    expect(out.entry?.balanceAfter.toString()).toBe('7.50');
    expect(w.balance.toString()).toBe('7.50');
    expect(w.version).toBe(2);
  });
  test('insufficient funds rejects without ledger nor balance change', () => {
    const w = wallet('1.00');
    const t = bet('2.00');
    expect(applyBet(w, t, { at, newId: () => 'e1' }).entry).toBeUndefined();
    expect([t.status, t.failureCode]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InsufficientFunds]);
    expect(w.balance.toString()).toBe('1.00');
    expect(w.version).toBe(1);
  });
  test('currency and player mismatch are rejected', () => {
    const t1 = bet('1.00', { money: Money.from('1.00', 'USD') });
    applyBet(wallet('10.00'), t1, { at });
    expect(t1.failureCode).toBe(FailureCode.CurrencyMismatch);
    const t2 = bet('1.00', { playerId: 'other' });
    applyBet(wallet('10.00'), t2, { at });
    expect(t2.failureCode).toBe(FailureCode.WalletNotFound);
  });
});

describe('failure code status map', () => {
  test('distinguishes each outcome class', () => {
    expect(String(FailureCode.ValidationError)).toBe('VALIDATION_ERROR');
    expect(httpStatusForFailure(FailureCode.ValidationError)).toBe(400);
    expect(httpStatusForFailure(FailureCode.WalletNotFound)).toBe(422);
    expect(httpStatusForFailure(FailureCode.IdempotencyConflict)).toBe(409);
    expect(httpStatusForFailure(FailureCode.InsufficientFunds)).toBe(422);
    expect(httpStatusForFailure(FailureCode.PermanentProcessingError)).toBe(500);
    expect(httpStatusForFailure(FailureCode.TemporarilyUnavailable)).toBe(503);
  });
});
