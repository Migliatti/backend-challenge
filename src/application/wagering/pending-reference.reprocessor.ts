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

/** A row leased by one claim. The token identifies that claim: only the holder of the latest token may act on the row. */
export interface PendingReferenceCandidate {
  readonly id: string;
  readonly walletId: string;
  readonly leaseToken: string;
}

/** Persistence port of the reprocessor: the adapter owns SQL, leases, row locks and the outbox. */
export interface PendingReferenceStore {
  /**
   * Short transaction: leases up to `limit` PENDING_REFERENCE rows due at `now`, oldest attempt first,
   * by moving their next attempt to `leaseUntil` and stamping a fresh lease token. Rows another instance
   * holds are skipped.
   */
  claimDue(now: Date, leaseUntil: Date, limit: number): Promise<PendingReferenceCandidate[]>;
  /**
   * Runs `handle` in one database transaction under the wallet's row lock, only if the transaction is
   * still PENDING_REFERENCE and `candidate.leaseToken` is still the row's latest token (re-read FOR UPDATE).
   * Otherwise it returns without calling `handle`: the row was resolved or re-claimed by another instance.
   */
  withClaimedReference(
    candidate: PendingReferenceCandidate,
    now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void>;
  /** Whether a failure leaves the row as it was (lock timeout, lost connection...): such a row is retried later, with no attempt consumed. */
  isTransient(error: unknown): boolean;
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

  /**
   * Claims up to `batchSize` due rows and processes them; returns how many were claimed. A row that fails
   * transiently is rolled back alone and left leased: it is retried when the lease runs out, with no attempt
   * consumed, and the rest of the batch still runs. A permanent failure is raised once the batch is done.
   */
  async runOnce(now: Date = new Date()): Promise<number> {
    const claimed = await this.store.claimDue(now, new Date(now.getTime() + PENDING_REFERENCE_LEASE_MS), this.batchSize);
    let permanent: { error: unknown } | undefined;
    for (const candidate of claimed) {
      try {
        await this.reprocess(candidate, now);
      } catch (error) {
        if (!this.store.isTransient(error)) permanent ??= { error };
      }
    }
    if (permanent) throw permanent.error;
    return claimed.length;
  }

  /** Handles one leased row under its wallet lock; a no-op when the lease is no longer the row's latest. */
  reprocess(candidate: PendingReferenceCandidate, now: Date): Promise<void> {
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
