import { describe, expect, test } from 'bun:test';
import { DEFAULT_PENDING_REFERENCE_POLICY } from '../../domain/wagering/pending-reference';
import {
  PendingReferenceReprocessor, type ClaimedReference, type PendingReferenceStore,
} from './pending-reference.reprocessor';

/** Stands in for a lock timeout or lost connection: the store reports it as transient. */
class TransientFailure extends Error {}
/** Stands in for a bug or a permanent database error: the store reports it as not transient. */
class PermanentFailure extends Error {}

interface Row { id: string; walletId: string; leaseToken: string }

/**
 * In-memory store. `claimDue` hands out the rows it was given (up to the limit); `withClaimedReference`
 * fails for rows listed in `failures` and otherwise records the row as handled, without calling the handler.
 */
class FakeStore implements PendingReferenceStore {
  lastLimit?: number;
  readonly handled: string[] = [];
  readonly failures = new Map<string, unknown>();

  constructor(private readonly rows: Row[]) {}

  async claimDue(_now: Date, _leaseUntil: Date, limit: number): Promise<Row[]> {
    this.lastLimit = limit;
    return this.rows.slice(0, limit);
  }

  async withClaimedReference(
    candidate: Row, _now: Date, _handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void> {
    const failure = this.failures.get(candidate.id);
    if (failure !== undefined) throw failure;
    this.handled.push(candidate.id);
  }

  isTransient(error: unknown): boolean {
    return error instanceof TransientFailure;
  }
}

const rows = (...ids: string[]): Row[] => ids.map((id) => ({ id, walletId: `wallet-${id}`, leaseToken: `lease-${id}` }));
const now = new Date('2026-12-01T12:00:00Z');

describe('PendingReferenceReprocessor batch', () => {
  test('claims at most batchSize rows per sweep', async () => {
    const store = new FakeStore(rows('a', 'b', 'c', 'd', 'e'));
    const reprocessor = new PendingReferenceReprocessor(store, DEFAULT_PENDING_REFERENCE_POLICY, 2);

    expect(await reprocessor.runOnce(now)).toBe(2);
    expect(store.lastLimit).toBe(2);
    expect(store.handled).toEqual(['a', 'b']);
  });

  test('defaults to 50 rows per sweep when no batch size is given', async () => {
    const store = new FakeStore(rows('a'));
    await new PendingReferenceReprocessor(store, DEFAULT_PENDING_REFERENCE_POLICY).runOnce(now);
    expect(store.lastLimit).toBe(50);
  });

  test('a transient failure rolls back only its row: the rest of the batch is still processed and nothing is thrown', async () => {
    const store = new FakeStore(rows('a', 'b', 'c'));
    store.failures.set('b', new TransientFailure('lock timeout'));
    const reprocessor = new PendingReferenceReprocessor(store, DEFAULT_PENDING_REFERENCE_POLICY, 10);

    await expect(reprocessor.runOnce(now)).resolves.toBe(3);
    expect(store.handled).toEqual(['a', 'c']);
  });

  test('a permanent failure is raised after the rest of the batch is processed', async () => {
    const store = new FakeStore(rows('a', 'b', 'c'));
    const bug = new PermanentFailure('unexpected');
    store.failures.set('a', bug);
    const reprocessor = new PendingReferenceReprocessor(store, DEFAULT_PENDING_REFERENCE_POLICY, 10);

    await expect(reprocessor.runOnce(now)).rejects.toBe(bug);
    expect(store.handled).toEqual(['b', 'c']);
  });
});
