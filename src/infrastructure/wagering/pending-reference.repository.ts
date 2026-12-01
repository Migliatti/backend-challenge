import { randomUUID } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import type {
  ClaimedReference, PendingReferenceCandidate, PendingReferenceStore,
} from '../../application/wagering/pending-reference.reprocessor';
import { metrics } from '../observability/metrics';
import { log } from '../observability/logger';
import { runWithLogContext, setLogContext } from '../observability/correlation';
import { errorClassOf, levelFor } from '../observability/error-class';
import { isLockConflict } from '../database/sqlstate';
import { classifyInfraError } from './infra-error';
import { LedgerWrite, type LedgerOutcome } from './ledger-write';
import { recordOutcome } from './wagering.outcome';

/**
 * Postgres adapter of the reprocessor's store: lease of due rows (with a fresh lease token per claim),
 * and the resolution of a leased row through Ledger Write, which owns the wallet lock, the outbox and the
 * versioned wallet update. The lease fence is the guard passed to Ledger Write. Counters, the outcome record
 * and the log of a failed attempt live here: they are recorded after commit, or on the failure path.
 */
export class PendingReferenceRepository implements PendingReferenceStore {
  private readonly ledger: LedgerWrite;

  constructor(
    private readonly orm: MikroORM,
    // Bounded like the submissions (Ledger Write applies lock_timeout): a wallet held by a concurrent writer
    // fails this row as transient (rolled back, no attempt consumed) instead of holding the batch and the lease.
    lockTimeoutMs: number,
  ) {
    this.ledger = new LedgerWrite(orm, lockTimeoutMs);
  }

  /** Counts the PENDING_REFERENCE transactions, for the pending-reference gauge. */
  async sampleBacklog(): Promise<void> {
    const [row] = await this.orm.em.getConnection().execute(
      'select count(*) as pending from wager_transactions where status = ?',
      [WagerTransactionStatus.PendingReference],
    );
    metrics.pendingReferenceTransactions.set(Number(row?.pending ?? 0));
  }

  async claimDue(now: Date, leaseUntil: Date, limit: number): Promise<PendingReferenceCandidate[]> {
    const rows = (await this.orm.em.getConnection().execute(
      `update wager_transactions set next_reference_attempt_at = ?, pending_reference_lease_token = ?
        where id in (
          select id from wager_transactions
           where status = ? and next_reference_attempt_at <= ?
           order by next_reference_attempt_at limit ? for update skip locked)
        returning id, wallet_id, pending_reference_lease_token`,
      [leaseUntil, randomUUID(), WagerTransactionStatus.PendingReference, now, limit],
    )) as { id: string; wallet_id: string; pending_reference_lease_token: string }[];
    return rows.map((row) => ({
      id: row.id, walletId: row.wallet_id, leaseToken: row.pending_reference_lease_token,
    }));
  }

  async withClaimedReference(
    candidate: PendingReferenceCandidate,
    now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void> {
    // One unit of work per claim: a fresh correlation id for this attempt, plus the transaction's ids.
    return runWithLogContext(
      { correlationId: randomUUID(), transactionId: candidate.id, walletId: candidate.walletId },
      () => this.attempt(candidate, now, handle),
    );
  }

  private async attempt(
    candidate: PendingReferenceCandidate,
    now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void> {
    // Counter updates are deferred until the transaction commits: a rolled-back outcome counts nothing.
    const onCommit: (() => void)[] = [];
    const started = performance.now();
    try {
      await this.ledger.resolve(
        { id: candidate.id, walletId: candidate.walletId },
        now,
        'worker',
        async (ctx): Promise<LedgerOutcome> => {
          // Reached only once the row is still PENDING_REFERENCE and the lease fence has passed: this claim acts.
          const { transaction } = ctx;
          setLogContext({ providerId: transaction.providerId });
          onCommit.push(() => metrics.pendingReferenceAttempts.inc());
          let outcome: LedgerOutcome = {};
          await handle({
            wallet: ctx.wallet,
            transaction,
            referenceAttempts: ctx.referenceAttempts,
            pendingSince: ctx.pendingSince,
            reversal: ctx.reversal,
            scheduleRetry: async (attempts, retryAt) => {
              outcome = { referenceAttempts: attempts, retryAt };
              onCommit.push(() => metrics.pendingReferenceRetries.inc());
            },
            complete: async (entry) => {
              outcome = { entry };
              // Counted and logged on commit, like the rest: a rolled-back outcome is not a result.
              const result = {
                transactionId: transaction.id, status: transaction.status, failureCode: transaction.failureCode,
                idempotentReplay: false,
              };
              onCommit.push(() => recordOutcome(result, transaction, { channel: 'worker' }, started));
              if (transaction.failureCode === FailureCode.ReferenceNotFound) {
                onCommit.push(() => metrics.pendingReferenceExpired.inc());
              }
            },
          });
          return outcome;
        },
        // Fence: the lease ran out while this claim waited for the lock and another claim took the row.
        (row) => {
          if (row.pending_reference_lease_token === candidate.leaseToken) return true;
          metrics.pendingReferenceLeaseLost.inc();
          return false;
        },
      );
    } catch (error) {
      // Same lock-conflict count as the submission path (recordError), so the metric means
      // one thing whichever channel waited for the wallet lock.
      if (isLockConflict(error)) metrics.walletLockTimeouts.inc({ channel: 'worker' });
      const errorClass = errorClassOf(error);
      if (errorClass === 'transient') metrics.pendingReferenceTransientErrors.inc();
      log(levelFor(errorClass), 'pending_reference.attempt_failed', { errorClass });
      throw error;
    }
    for (const count of onCommit) count();
  }

  isTransient(error: unknown): boolean {
    return classifyInfraError(error).code === FailureCode.TemporarilyUnavailable;
  }
}
