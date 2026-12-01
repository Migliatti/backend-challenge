import { describe, expect, test } from 'bun:test';
import { Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { DEFAULT_PENDING_REFERENCE_POLICY } from '../../domain/wagering/pending-reference';
import {
  WagerSubmission, type InboxReceipt, type StoredSubmission, type SubmissionChannel, type SubmissionDecision,
  type SubmissionObserver, type SubmissionResult, type WagerSubmissionStore,
} from './wager-submission';

const now = new Date('2026-12-01T12:00:00Z');

/** Stands in for a lost connection or a lock timeout: the fake store classifies it as transient. */
class TransientFault extends Error {
  readonly transient = true;
}
/** Stands in for a bug or a permanent database error. */
class PermanentFault extends Error {}

/**
 * In-memory store. `apply` runs the decision on the wallet it holds, as Ledger Write does, and keeps the row.
 * Failures can be injected per method; everything else follows the port's contract.
 */
class FakeStore implements WagerSubmissionStore {
  readonly wallets = new Map<string, Wallet>();
  readonly rows = new Map<string, StoredSubmission & { walletId: string }>();
  readonly seenInbox = new Set<string>();
  applyError?: unknown;
  recordError?: unknown;
  /** Set to make `findOriginal` see nothing, as when the original vanished. */
  hideOriginals = false;

  async apply(tx: WagerTransaction, _at: Date, _channel: SubmissionChannel, decide: SubmissionDecision, inbox?: InboxReceipt) {
    if (this.applyError !== undefined) throw this.applyError;
    if (inbox && this.seenInbox.has(inbox.messageId)) return undefined;
    if (this.keyOf(tx)) return undefined;
    const wallet = this.wallets.get(tx.walletId);
    decide({ wallet, transaction: tx, reversal: {} });
    if (inbox) this.seenInbox.add(inbox.messageId);
    this.rows.set(tx.id, this.rowOf(tx, wallet));
    return { balance: wallet && discloses(tx) ? wallet.balance : undefined };
  }

  async recordFailed(failed: WagerTransaction, _at: Date, inbox?: InboxReceipt) {
    if (this.recordError !== undefined) throw this.recordError;
    const wallet = this.wallets.get(failed.walletId);
    if (!wallet) return undefined;
    if (this.keyOf(failed)) return undefined;
    if (inbox) this.seenInbox.add(inbox.messageId);
    this.rows.set(failed.id, this.rowOf(failed, wallet));
    return { balance: wallet.balance };
  }

  async findOriginal(tx: WagerTransaction): Promise<StoredSubmission | undefined> {
    return this.hideOriginals ? undefined : this.keyOf(tx);
  }

  classify(error: unknown): WageringError {
    if (error instanceof WageringError) return error;
    if (error instanceof TransientFault) return new WageringError(FailureCode.TemporarilyUnavailable, 'transient');
    return new WageringError(FailureCode.PermanentProcessingError, 'Internal error');
  }

  private keyOf(tx: WagerTransaction): (StoredSubmission & { walletId: string }) | undefined {
    for (const row of this.rows.values()) {
      if (row.idempotencyKey === tx.idempotencyKey) return row;
    }
    return undefined;
  }

  private rowOf(tx: WagerTransaction, wallet: Wallet | undefined): StoredSubmission & { walletId: string } {
    const disclosed = wallet && discloses(tx);
    return {
      transactionId: tx.id, status: tx.status, failureCode: tx.failureCode, idempotencyKey: tx.idempotencyKey,
      payloadHash: tx.payloadHash, walletId: tx.walletId,
      resultBalance: disclosed ? wallet!.balance : null,
    };
  }
}

const discloses = (tx: WagerTransaction) => tx.failureCode !== FailureCode.WalletNotFound;

class RecordingObserver implements SubmissionObserver {
  readonly resolvedCalls: SubmissionResult[] = [];
  readonly resolvedTraces: { channel: SubmissionChannel; startedAt: number }[] = [];
  readonly failedCalls: unknown[] = [];
  readonly failedTraces: { channel: SubmissionChannel }[] = [];
  resolved(result: SubmissionResult, _tx: WagerTransaction, trace: { channel: SubmissionChannel; startedAt: number }) {
    this.resolvedCalls.push(result);
    this.resolvedTraces.push(trace);
  }
  failed(error: unknown, trace: { channel: SubmissionChannel }) {
    this.failedCalls.push(error);
    this.failedTraces.push(trace);
  }
}

function fixture(balance = '100.00') {
  const store = new FakeStore();
  const observer = new RecordingObserver();
  const wallet = Wallet.rehydrate({
    id: 'wallet-1', playerId: 'player-1', currency: 'BRL', balance: Money.from(balance, 'BRL'),
    version: 1, createdAt: now, updatedAt: now,
  });
  store.wallets.set(wallet.id, wallet);
  const submission = new WagerSubmission(store, observer, { pendingPolicy: DEFAULT_PENDING_REFERENCE_POLICY });
  return { store, observer, submission };
}

let seq = 0;
function bet(overrides: { key?: string; amount?: string; walletId?: string; payloadHash?: string; externalTransactionId?: string } = {}) {
  seq += 1;
  const ext = overrides.externalTransactionId ?? `ext-${seq}`;
  return WagerTransaction.create({
    id: `tx-${seq}`, providerId: 'provider-a', externalTransactionId: ext,
    idempotencyKey: overrides.key ?? `key-${seq}`, payloadHash: overrides.payloadHash ?? `hash-${seq}`,
    walletId: overrides.walletId ?? 'wallet-1', playerId: 'player-1', roundId: 'round-1', gameId: 'game-1',
    kind: WagerTransactionKind.Bet, money: Money.from(overrides.amount ?? '10.00', 'BRL'), createdAt: now,
  });
}

/** What the call rejected with, whatever it is. */
async function thrownBy(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected a rejection');
}

async function codeOf(fn: () => Promise<unknown>): Promise<WageringError> {
  try {
    await fn();
  } catch (err) {
    return err as WageringError;
  }
  throw new Error('expected a rejection');
}

describe('WagerSubmission: outcomes of a new transaction', () => {
  test('a BET is applied and answers PROCESSED with the balance after it', async () => {
    const { observer, submission } = fixture();
    const r = await submission.submitTransaction(bet(), now);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Processed, idempotentReplay: false });
    expect(r.balance?.toString()).toBe('90.00');
    expect(observer.resolvedCalls).toHaveLength(1);
    expect(observer.failedCalls).toHaveLength(0);
  });

  test('an unknown wallet is REJECTED with no balance', async () => {
    const { submission } = fixture();
    const r = await submission.submitTransaction(bet({ walletId: 'nobody' }), now);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Rejected, failureCode: FailureCode.WalletNotFound, idempotentReplay: false });
    expect(r.balance).toBeUndefined();
  });

  test('a business rule rejects the BET as a result, not as an error', async () => {
    const { submission } = fixture('1.00');
    const r = await submission.submitTransaction(bet({ amount: '10.00' }), now);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Rejected, failureCode: FailureCode.InsufficientFunds });
  });

  test('the inbox receipt makes a redelivered message resolve to its original', async () => {
    const { submission } = fixture();
    const inbox = { consumerName: 'wager-transactions', messageId: 'm-1' };
    await submission.submitTransaction(bet({ key: 'k-inbox', payloadHash: 'h', externalTransactionId: 'e-inbox' }), now, inbox);
    const again = bet({ key: 'k-inbox', payloadHash: 'h', externalTransactionId: 'e-inbox' });
    const r = await submission.submitTransaction(again, now, inbox);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Processed, idempotentReplay: true });
  });
});

describe('WagerSubmission: duplicates', () => {
  test('the same key with the same payload replays the original result', async () => {
    const { observer, submission } = fixture();
    await submission.submitTransaction(bet({ key: 'k-dup', payloadHash: 'h', externalTransactionId: 'e-dup' }), now);
    const r = await submission.submitTransaction(bet({ key: 'k-dup', payloadHash: 'h', externalTransactionId: 'e-dup' }), now);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Processed, idempotentReplay: true });
    expect(r.balance?.toString()).toBe('90.00');
    expect(observer.resolvedCalls.at(-1)!.idempotentReplay).toBe(true);
  });

  test('the same key with a different payload is IDEMPOTENCY_CONFLICT (409)', async () => {
    const { submission } = fixture();
    await submission.submitTransaction(bet({ key: 'k-conf', payloadHash: 'h1', externalTransactionId: 'e-conf' }), now);
    const err = await codeOf(() => submission.submitTransaction(
      bet({ key: 'k-conf', payloadHash: 'h2', externalTransactionId: 'e-conf' }), now,
    ));
    expect(err.code).toBe(FailureCode.IdempotencyConflict);
    expect(err.httpStatus).toBe(409);
  });

  test('an original still in flight is TEMPORARILY_UNAVAILABLE (503)', async () => {
    const { store, submission } = fixture();
    const tx = bet({ key: 'k-flight', payloadHash: 'h', externalTransactionId: 'e-flight' });
    store.rows.set(tx.id, {
      transactionId: 'other', status: WagerTransactionStatus.Pending, idempotencyKey: 'k-flight', payloadHash: 'h',
      walletId: 'wallet-1', resultBalance: null,
    });
    const err = await codeOf(() => submission.submitTransaction(tx, now));
    expect(err.code).toBe(FailureCode.TemporarilyUnavailable);
    expect(err.message).toBe('Original request still in flight; retry');
  });

  test('a duplicate that cannot be found any more is TEMPORARILY_UNAVAILABLE (503)', async () => {
    const { store, submission } = fixture();
    store.hideOriginals = true;
    store.seenInbox.add('m-gone');
    const err = await codeOf(() => submission.submitTransaction(
      bet({ key: 'k-gone' }), now, { consumerName: 'wager-transactions', messageId: 'm-gone' },
    ));
    expect(err.code).toBe(FailureCode.TemporarilyUnavailable);
    expect(err.message).toBe('Duplicate vanished; retry');
  });
});

describe('WagerSubmission: infrastructure errors', () => {
  test('a transient error is rethrown as it was raised, and nothing is recorded', async () => {
    const { store, observer, submission } = fixture();
    const fault = new TransientFault('lost connection');
    const tx = bet();
    store.applyError = fault;
    expect(await thrownBy(() => submission.submitTransaction(tx, now))).toBe(fault);
    expect(store.rows.size).toBe(0);
    expect(observer.failedCalls).toEqual([fault]);
    expect(observer.failedTraces).toEqual([{ channel: 'http' }]);
  });

  test('a permanent error is recorded as FAILED and answered as a result', async () => {
    const { store, observer, submission } = fixture();
    store.applyError = new PermanentFault('invariant broken');
    const tx = bet({ key: 'k-perm' });
    const r = await submission.submitTransaction(tx, now);
    expect(r).toMatchObject({
      status: WagerTransactionStatus.Failed, failureCode: FailureCode.PermanentProcessingError, idempotentReplay: false,
    });
    expect(r.balance?.toString()).toBe('100.00');
    expect(store.rows.get(tx.id)).toMatchObject({ status: WagerTransactionStatus.Failed });
    expect(observer.failedCalls).toHaveLength(0);
  });

  test('a FAILED replay answers the same FAILED result with idempotentReplay', async () => {
    const { store, submission } = fixture();
    store.applyError = new PermanentFault('invariant broken');
    const same = { key: 'k-perm-2', payloadHash: 'h', externalTransactionId: 'e-perm-2' };
    await submission.submitTransaction(bet(same), now);
    store.applyError = undefined;
    const r = await submission.submitTransaction(bet(same), now);
    expect(r).toMatchObject({ status: WagerTransactionStatus.Failed, idempotentReplay: true });
  });

  test('a permanent error that cannot be recorded is rethrown as it was raised, and recorded nowhere', async () => {
    const { store, observer, submission } = fixture();
    const fault = new PermanentFault('invariant broken');
    store.applyError = fault;
    store.recordError = new Error('disk full');
    expect(await thrownBy(() => submission.submitTransaction(bet({ key: 'k-unrec' }), now))).toBe(fault);
    expect(store.rows.size).toBe(0);
    expect(observer.failedCalls).toEqual([fault]);
  });

  test('a SyntaxError that cannot be recorded is rethrown as it was raised, so the queue can send it to the DLQ', async () => {
    const { store, submission } = fixture();
    const malformed = new SyntaxError('bad json');
    store.applyError = malformed;
    store.recordError = new Error('disk full');
    expect(await thrownBy(() => submission.submitTransaction(bet({ key: 'k-syntax' }), now))).toBe(malformed);
  });

  test('an HTTP submission is reported on the http channel, a queue message on the sqs channel', async () => {
    const { store, observer, submission } = fixture();
    store.applyError = new TransientFault('lost connection');
    await thrownBy(() => submission.submitTransaction(bet(), now));
    store.applyError = undefined;
    await submission.submitTransaction(bet({ key: 'k-http-ok' }), now);
    await submission.submitTransaction(
      bet({ key: 'k-sqs-ok' }), now, { consumerName: 'wager-transactions', messageId: 'envelope-2' },
    );
    expect(observer.failedTraces).toEqual([{ channel: 'http' }]);
    expect(observer.resolvedTraces.map((t) => t.channel)).toEqual(['http', 'sqs']);
  });

  test('the duration clock is the caller start when one is given, else the call', async () => {
    const { observer, submission } = fixture();
    await submission.submitTransaction(bet({ key: 'k-clock-1' }), now, undefined, { startedAt: 123 });
    expect(observer.resolvedTraces[0]!.startedAt).toBe(123);
    const before = performance.now();
    await submission.submitTransaction(bet({ key: 'k-clock-2' }), now);
    expect(observer.resolvedTraces[1]!.startedAt).toBeGreaterThanOrEqual(before);
  });

  test('a permanent error on a missing wallet cannot be recorded and resolves as a vanished duplicate', async () => {
    const { store, submission } = fixture();
    store.applyError = new PermanentFault('invariant broken');
    const err = await codeOf(() => submission.submitTransaction(bet({ walletId: 'nobody' }), now));
    expect(err.code).toBe(FailureCode.TemporarilyUnavailable);
    expect(err.message).toBe('Duplicate vanished; retry');
  });

  test('a WageringError already raised by the store passes through unchanged', async () => {
    const { store, submission } = fixture();
    const domain = new WageringError(FailureCode.TemporarilyUnavailable, 'Concurrent wallet update');
    store.applyError = domain;
    const err = await codeOf(() => submission.submitTransaction(bet(), now));
    expect(err).toBe(domain);
  });
});
