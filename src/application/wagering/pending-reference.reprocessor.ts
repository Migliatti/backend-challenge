import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { Wallet } from '../../domain/wallet/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { eventsForTransaction, type IntegrationEvent } from '../../domain/events/integration-event';
import { applyTransaction } from '../../domain/wagering/apply-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import { nextPendingReferenceAttempt, type PendingReferencePolicy } from '../../domain/wagering/pending-reference';

/**
 * How long a claim keeps its rows away from other instances. A claimant that dies
 * mid-batch leaves its rows leased until this runs out, then they are due again.
 */
export const PENDING_REFERENCE_LEASE_MS = 30_000;

/** A PENDING_REFERENCE transaction claimed by this instance: its wallet is locked and its status re-read. */
export interface ClaimedReference {
  readonly wallet: Wallet;
  readonly transaction: WagerTransaction;
  /** Failed reference lookups made before this one. */
  readonly referenceAttempts: number;
  /** When the transaction became PENDING_REFERENCE; the TTL is counted from here. */
  readonly pendingSince: Date;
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

/** Persistence port of the reprocessor: the adapter owns SQL, leases, row locks and the outbox. */
export interface PendingReferenceStore {
  /**
   * Short transaction: leases up to `limit` PENDING_REFERENCE rows due at `now`, oldest attempt first,
   * by moving their next attempt to `leaseUntil`. Rows another instance holds are skipped.
   */
  claimDue(now: Date, leaseUntil: Date, limit: number): Promise<{ id: string; walletId: string }[]>;
  /**
   * Runs `handle` in one database transaction under the wallet's row lock, only if the transaction is
   * still PENDING_REFERENCE (re-read FOR UPDATE). Otherwise it returns without calling `handle`.
   */
  withClaimedReference(
    candidate: { id: string; walletId: string },
    now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void>;
}

/**
 * Re-applies due PENDING_REFERENCE reversals. Safe with many instances: rows are leased first
 * (short transaction, SKIP LOCKED), then each is handled under its wallet's row lock (the same lock
 * every ledger writer takes) and re-read, so a reversal is applied at most once; the reversal_once
 * unique index is the database backstop.
 */
export class PendingReferenceReprocessor {
  constructor(
    private readonly store: PendingReferenceStore,
    private readonly policy: PendingReferencePolicy,
    private readonly batchSize = 50,
  ) {}

  /** Claims up to `batchSize` due rows and processes them; returns how many were claimed. */
  async runOnce(now: Date = new Date()): Promise<number> {
    const claimed = await this.store.claimDue(now, new Date(now.getTime() + PENDING_REFERENCE_LEASE_MS), this.batchSize);
    for (const candidate of claimed) await this.reprocess(candidate, now);
    return claimed.length;
  }

  private reprocess(candidate: { id: string; walletId: string }, now: Date): Promise<void> {
    return this.store.withClaimedReference(candidate, now, async (claimed) => {
      const { wallet, transaction: tx, reversal } = claimed;
      const eventContext = { correlationId: tx.idempotencyKey, at: now };

      if (!reversal.reference) {
        const attempts = claimed.referenceAttempts + 1;
        const decision = nextPendingReferenceAttempt({ attempts, pendingSince: claimed.pendingSince, now }, this.policy);
        if ('retryAt' in decision) {
          await claimed.missedLookup(attempts, decision.retryAt);
          return;
        }
        await claimed.missedLookup(attempts);
        tx.reject(FailureCode.ReferenceNotFound, now);
        await claimed.complete(undefined, eventsForTransaction(tx, wallet, undefined, eventContext));
        return;
      }

      const { entry } = applyTransaction(wallet, tx, { at: now, ...reversal });
      await claimed.complete(entry, eventsForTransaction(tx, wallet, entry, eventContext));
    });
  }
}
