import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { eventsForTransaction, type IntegrationEvent } from '../../domain/events/integration-event';
import { applyTransaction } from '../../domain/wagering/apply-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import { nextPendingReferenceAttempt } from '../../domain/wagering/pending-reference';

/** A PENDING_REFERENCE transaction whose wallet is locked and whose row is still due. */
export interface DueReference {
  readonly wallet: Wallet;
  readonly transaction: WagerTransaction;
  /** Failed reference lookups made before this one. */
  readonly pendingAttempts: number;
  /** The reference transaction, if it has arrived by now, and whether it was already reversed by this kind. */
  readonly reversal: { reference?: WagerTransaction; alreadyReversed?: boolean };
  /**
   * Records a failed reference lookup. With `retryAt` the attempt is saved for later; without it the
   * caller gives up on the reference (the transaction is then rejected through `complete`).
   */
  missedLookup(attempts: number, retryAt?: Date): Promise<void>;
  /** Stores the transaction's outcome, its ledger entry (if any) and the events it produced. */
  complete(entry: WalletLedgerEntry | undefined, events: IntegrationEvent<unknown>[]): Promise<void>;
}

/** Persistence port of the reprocessor: the adapter owns SQL, row locks and the outbox. */
export interface PendingReferenceStore {
  /** Up to `limit` PENDING_REFERENCE transactions due at `now`, oldest attempt first. */
  findDue(now: Date, limit: number): Promise<{ id: string; walletId: string }[]>;
  /**
   * Runs `handle` in one database transaction under the wallet's row lock, only if the transaction is
   * still PENDING_REFERENCE and due (re-read FOR UPDATE). Otherwise it returns without calling `handle`.
   */
  withDueReference(
    candidate: { id: string; walletId: string },
    now: Date,
    handle: (due: DueReference) => Promise<void>,
  ): Promise<void>;
}

/**
 * Re-applies due PENDING_REFERENCE reversals. Safe with many instances: each
 * transaction is handled under its wallet's row lock (the same lock every
 * ledger writer takes), then re-read FOR UPDATE and skipped unless it is still
 * PENDING_REFERENCE and due, so a reversal is applied at most once; the
 * reversal_once unique index is the database backstop.
 */
export class PendingReferenceReprocessor {
  constructor(
    private readonly store: PendingReferenceStore,
    private readonly batchSize = 50,
  ) {}

  /** Processes up to `batchSize` due rows; returns how many were examined. */
  async runOnce(now: Date = new Date()): Promise<number> {
    const due = await this.store.findDue(now, this.batchSize);
    for (const candidate of due) await this.reprocess(candidate, now);
    return due.length;
  }

  private reprocess(candidate: { id: string; walletId: string }, now: Date): Promise<void> {
    return this.store.withDueReference(candidate, now, async (due) => {
      const { wallet, transaction: tx, reversal } = due;
      const eventContext = { correlationId: tx.idempotencyKey, at: now };

      if (!reversal.reference) {
        const attempts = due.pendingAttempts + 1;
        const decision = nextPendingReferenceAttempt({ attempts, createdAt: tx.createdAt, now });
        if ('retryAt' in decision) {
          await due.missedLookup(attempts, decision.retryAt);
          return;
        }
        await due.missedLookup(attempts);
        tx.reject(FailureCode.ReferenceNotFound, now);
        await due.complete(undefined, eventsForTransaction(tx, wallet, undefined, eventContext));
        return;
      }

      const { entry } = applyTransaction(wallet, tx, { at: now, ...reversal });
      await due.complete(entry, eventsForTransaction(tx, wallet, entry, eventContext));
    });
  }
}
