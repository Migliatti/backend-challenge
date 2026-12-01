import { describe, expect, test } from 'bun:test';
import { Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import { DEFAULT_PENDING_REFERENCE_POLICY, type PendingReferencePolicy } from '../../domain/wagering/pending-reference';
import {
  PendingReferenceReprocessor, type ClaimedReference, type PendingReferenceCandidate, type PendingReferenceStore,
} from './pending-reference.reprocessor';

/** Stands in for a lock timeout or lost connection: the store reports it as transient. */
class TransientFailure extends Error {}
/** Stands in for a bug or a permanent database error: the store reports it as not transient. */
class PermanentFailure extends Error {}

const now = new Date('2026-12-01T12:00:00Z');
const D = DEFAULT_PENDING_REFERENCE_POLICY;

const rows = (...ids: string[]): PendingReferenceCandidate[] =>
  ids.map((id) => ({ id, walletId: `wallet-${id}`, leaseToken: `lease-${id}` }));

/** A PENDING_REFERENCE REFUND whose reference (`bet`) has not arrived. */
function pendingRefund(id: string): WagerTransaction {
  return WagerTransaction.rehydrate({
    id, providerId: 'provider-a', externalTransactionId: `ext-${id}`, idempotencyKey: `key-${id}`, payloadHash: 'hash',
    walletId: `wallet-${id}`, playerId: 'player-1', roundId: 'round-1', gameId: 'game-1',
    kind: WagerTransactionKind.Refund, money: Money.from('10.00', 'BRL'), referenceExternalTransactionId: 'bet',
    createdAt: now, status: WagerTransactionStatus.PendingReference,
  });
}

/**
 * In-memory store. `claimDue` hands out the rows it was given (up to the limit). `withClaimedReference`
 * fails for rows listed in `failures`; otherwise it hands the handler a claim whose reference is missing
 * and whose `referenceAttempts` is `attempts`, and records what the reprocessor did with it.
 */
class FakeStore implements PendingReferenceStore {
  lastLimit?: number;
  leaseUntil?: Date;
  readonly log: string[] = [];
  readonly failures = new Map<string, unknown>();

  constructor(private readonly candidates: PendingReferenceCandidate[], private readonly attempts = 0) {}

  async claimDue(_now: Date, leaseUntil: Date, limit: number): Promise<PendingReferenceCandidate[]> {
    this.lastLimit = limit;
    this.leaseUntil = leaseUntil;
    return this.candidates.slice(0, limit);
  }

  async withClaimedReference(
    candidate: PendingReferenceCandidate,
    _now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void> {
    const failure = this.failures.get(candidate.id);
    if (failure !== undefined) throw failure;
    const transaction = pendingRefund(candidate.id);
    await handle({
      wallet: Wallet.rehydrate({
        id: candidate.walletId, playerId: 'player-1', currency: 'BRL', balance: Money.from('100.00', 'BRL'),
        version: 1, createdAt: now, updatedAt: now,
      }),
      transaction,
      referenceAttempts: this.attempts,
      pendingSince: now,
      reversal: {},
      scheduleRetry: async (attempts, retryAt) => {
        this.log.push(`retry:${candidate.id}:${attempts}:${retryAt.getTime() - now.getTime()}`);
      },
      complete: async () => {
        this.log.push(`complete:${candidate.id}:${transaction.failureCode}`);
      },
    });
  }

  isTransient(error: unknown): boolean {
    return error instanceof TransientFailure;
  }
}

const settings = (over: Partial<{ policy: PendingReferencePolicy; batchSize: number; leaseMs: number }> = {}) => ({
  policy: D, batchSize: 50, leaseMs: 30_000, ...over,
});

describe('PendingReferenceReprocessor batch', () => {
  test('claims at most batchSize rows per sweep', async () => {
    const store = new FakeStore(rows('a', 'b', 'c', 'd', 'e'));
    const reprocessor = new PendingReferenceReprocessor(store, settings({ batchSize: 2 }));

    expect(await reprocessor.runOnce(now)).toBe(2);
    expect(store.lastLimit).toBe(2);
    expect(store.log).toHaveLength(2);
  });

  test('leases every row it claims for leaseMs from the sweep time', async () => {
    const store = new FakeStore(rows('a'));
    await new PendingReferenceReprocessor(store, settings({ leaseMs: 1234 })).runOnce(now);
    expect(store.leaseUntil).toEqual(new Date(now.getTime() + 1234));
  });

  test('a transient failure rolls back only its row: the rest of the batch is still processed and nothing is thrown', async () => {
    const store = new FakeStore(rows('a', 'b', 'c'));
    store.failures.set('b', new TransientFailure('lock timeout'));
    const reprocessor = new PendingReferenceReprocessor(store, settings({ batchSize: 10 }));

    await expect(reprocessor.runOnce(now)).resolves.toBe(3);
    expect(store.log.map((l) => l.split(':')[1])).toEqual(['a', 'c']);
  });

  test('a permanent failure is raised after the rest of the batch is processed', async () => {
    const store = new FakeStore(rows('a', 'b', 'c'));
    const bug = new PermanentFailure('unexpected');
    store.failures.set('a', bug);
    const reprocessor = new PendingReferenceReprocessor(store, settings({ batchSize: 10 }));

    await expect(reprocessor.runOnce(now)).rejects.toBe(bug);
    expect(store.log.map((l) => l.split(':')[1])).toEqual(['b', 'c']);
  });
});

describe('a missing reference', () => {
  test('is retried with the next attempt count and the policy delay while the policy allows it', async () => {
    const store = new FakeStore(rows('a'), 2);
    await new PendingReferenceReprocessor(store, settings()).runOnce(now);
    // third failed lookup: delay = base * factor^3 = 8s, and the attempt count stored is 3
    expect(store.log).toEqual(['retry:a:3:8000']);
  });

  test('the lookup that exhausts maxAttempts expires the reversal without counting itself as a stored attempt', async () => {
    const policy = { ...D, maxAttempts: 3 };
    const store = new FakeStore(rows('a'), 2);
    await new PendingReferenceReprocessor(store, settings({ policy })).runOnce(now);
    // the third lookup is the last one: it rejects (complete) and no retry is scheduled
    expect(store.log).toEqual([`complete:a:${FailureCode.ReferenceNotFound}`]);
  });
});
