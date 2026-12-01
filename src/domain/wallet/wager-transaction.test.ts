import { describe, expect, test } from 'bun:test';
import { Money } from '../money/money';
import { FailureCode } from '../wagering/failure-code';
import {
  InvalidTransactionStateError, WagerTransaction, WagerTransactionKind, WagerTransactionStatus,
  type WagerTransactionState,
} from './wager-transaction';

const brl = (a: string) => Money.from(a, 'BRL');
const at = new Date('2026-01-01T00:00:00Z');

const submitted = (kind: WagerTransactionKind): WagerTransaction =>
  WagerTransaction.create({
    id: 't1', providerId: 'prov', externalTransactionId: 'x1', idempotencyKey: 'prov:x1', payloadHash: 'h1',
    walletId: 'w1', playerId: 'p1', roundId: 'r1', gameId: 'g1', kind, money: brl('1.00'),
    referenceExternalTransactionId: kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback
      ? 'ref-1' : undefined,
    createdAt: at,
  });

/** Builds a transaction already sitting in `status` (rehydration does not validate transitions). */
const inStatus = (status: WagerTransactionStatus): WagerTransaction => {
  const base = submitted(WagerTransactionKind.Bet);
  const state: WagerTransactionState = {
    id: base.id, providerId: base.providerId, externalTransactionId: base.externalTransactionId,
    idempotencyKey: base.idempotencyKey, payloadHash: base.payloadHash, walletId: base.walletId,
    playerId: base.playerId, roundId: base.roundId, gameId: base.gameId, kind: base.kind, money: base.money,
    createdAt: at, status,
    ...(status === WagerTransactionStatus.Processed ? { processedAt: at } : {}),
    ...(status === WagerTransactionStatus.Rejected ? { failureCode: FailureCode.InsufficientFunds, processedAt: at } : {}),
    ...(status === WagerTransactionStatus.Failed ? { failureCode: FailureCode.PermanentProcessingError, processedAt: at } : {}),
  };
  return WagerTransaction.rehydrate(state);
};

const TERMINAL = [
  WagerTransactionStatus.Processed, WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed,
] as const;

describe('WagerTransaction.affectsBalance', () => {
  test('LOSS never moves balance', () => {
    expect(submitted(WagerTransactionKind.Loss).affectsBalance()).toBe(false);
  });
  test('BET, WIN, REFUND and ROLLBACK move balance', () => {
    for (const kind of [
      WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund, WagerTransactionKind.Rollback,
    ]) {
      expect(submitted(kind).affectsBalance()).toBe(true);
    }
  });
  test('internal OPENING credits the wallet', () => {
    const opening = WagerTransaction.opening({ id: 'o1', walletId: 'w1', playerId: 'p1', money: brl('0.00'), at });
    expect(opening.affectsBalance()).toBe(true);
  });
});

describe('WagerTransaction.requiresReference', () => {
  test('REFUND and ROLLBACK require a reference', () => {
    expect(submitted(WagerTransactionKind.Refund).requiresReference()).toBe(true);
    expect(submitted(WagerTransactionKind.Rollback).requiresReference()).toBe(true);
  });
  test('BET, WIN and LOSS do not require a reference', () => {
    expect(submitted(WagerTransactionKind.Bet).requiresReference()).toBe(false);
    expect(submitted(WagerTransactionKind.Win).requiresReference()).toBe(false);
    expect(submitted(WagerTransactionKind.Loss).requiresReference()).toBe(false);
  });
});

describe('WagerTransaction valid transitions', () => {
  test('PENDING -> PROCESSED', () => {
    const t = submitted(WagerTransactionKind.Bet);
    t.markProcessed(undefined, at);
    expect([t.status, t.processedAt]).toEqual([WagerTransactionStatus.Processed, at]);
  });
  test('PENDING -> REJECTED carries the failure code', () => {
    const t = submitted(WagerTransactionKind.Bet);
    t.reject(FailureCode.InsufficientFunds, at);
    expect([t.status, t.failureCode]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InsufficientFunds]);
  });
  test('PENDING -> FAILED carries the failure code', () => {
    const t = submitted(WagerTransactionKind.Bet);
    t.fail(FailureCode.PermanentProcessingError, at);
    expect([t.status, t.failureCode]).toEqual([WagerTransactionStatus.Failed, FailureCode.PermanentProcessingError]);
  });
  test('PENDING -> PENDING_REFERENCE', () => {
    const t = submitted(WagerTransactionKind.Refund);
    t.markPendingReference();
    expect(t.status).toBe(WagerTransactionStatus.PendingReference);
    expect(t.isTerminal()).toBe(false);
  });
  test('PENDING_REFERENCE -> PROCESSED', () => {
    const t = inStatus(WagerTransactionStatus.PendingReference);
    t.markProcessed('ref-id', at);
    expect([t.status, t.referenceTransactionId]).toEqual([WagerTransactionStatus.Processed, 'ref-id']);
  });
  test('PENDING_REFERENCE -> REJECTED', () => {
    const t = inStatus(WagerTransactionStatus.PendingReference);
    t.reject(FailureCode.ReferenceNotFound, at);
    expect(t.status).toBe(WagerTransactionStatus.Rejected);
  });
  test('PENDING_REFERENCE -> FAILED', () => {
    const t = inStatus(WagerTransactionStatus.PendingReference);
    t.fail(FailureCode.PermanentProcessingError, at);
    expect(t.status).toBe(WagerTransactionStatus.Failed);
  });
});

describe('WagerTransaction transitions out of a terminal state', () => {
  test.each(TERMINAL)('%s rejects every transition with InvalidTransactionStateError', (from) => {
    const t = () => inStatus(from);
    expect(() => t().markProcessed(undefined, at)).toThrow(InvalidTransactionStateError);
    expect(() => t().markPendingReference()).toThrow(InvalidTransactionStateError);
    expect(() => t().reject(FailureCode.InsufficientFunds, at)).toThrow(InvalidTransactionStateError);
    expect(() => t().fail(FailureCode.PermanentProcessingError, at)).toThrow(InvalidTransactionStateError);
  });

  test('a terminal transaction keeps its status and failure code after a rejected transition', () => {
    const t = inStatus(WagerTransactionStatus.Rejected);
    expect(() => t.markProcessed(undefined, at)).toThrow(InvalidTransactionStateError);
    expect([t.status, t.failureCode]).toEqual([WagerTransactionStatus.Rejected, FailureCode.InsufficientFunds]);
  });
});

describe('WagerTransaction transitions not in the explicit table', () => {
  test('PENDING_REFERENCE -> PENDING_REFERENCE is not a valid transition', () => {
    const t = inStatus(WagerTransactionStatus.PendingReference);
    expect(() => t.markPendingReference()).toThrow(InvalidTransactionStateError);
  });
});
