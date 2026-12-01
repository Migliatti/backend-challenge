import { randomUUID } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import type {
  ClaimedReference, PendingReferenceCandidate, PendingReferenceStore,
} from '../../application/wagering/pending-reference.reprocessor';
import { metrics } from '../observability/metrics';
import { classifyInfraError } from './infra-error';
import { LedgerWrite, type LedgerOutcome } from './ledger-write';

/**
 * Postgres adapter of the reprocessor's store: lease of due rows (with a fresh lease token per claim),
 * and the resolution of a leased row through Ledger Write, which owns the wallet lock, the outcome and the
 * outbox. The lease fence is the guard passed to Ledger Write; the counters are recorded after commit.
 */
export class PendingReferenceRepository implements PendingReferenceStore {
  private readonly ledger: LedgerWrite;

  constructor(
    private readonly orm: MikroORM,
    lockTimeoutMs: number,
  ) {
    this.ledger = new LedgerWrite(orm, lockTimeoutMs);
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
    // Counter updates are deferred until the transaction commits: a rolled-back outcome counts nothing.
    const onCommit: (() => void)[] = [];
    try {
      // Bounded like the submissions (Ledger Write applies lock_timeout): a wallet held by a concurrent writer
      // fails this row as transient (rolled back, no attempt consumed) instead of holding the batch and the lease.
      await this.ledger.resolve(
        { id: candidate.id, walletId: candidate.walletId },
        now,
        async (ctx): Promise<LedgerOutcome> => {
          let outcome: LedgerOutcome = {};
          await handle({
            wallet: ctx.wallet,
            transaction: ctx.transaction,
            referenceAttempts: ctx.referenceAttempts,
            pendingSince: ctx.pendingSince,
            reversal: ctx.reversal,
            scheduleRetry: async (attempts, retryAt) => {
              outcome = { referenceAttempts: attempts, retryAt };
              onCommit.push(() => metrics.inc('pending_reference_retries_total'));
            },
            complete: async (entry) => {
              outcome = { entry };
              if (ctx.transaction.failureCode === FailureCode.ReferenceNotFound) {
                onCommit.push(() => metrics.inc('pending_reference_expired_total'));
              }
            },
          });
          return outcome;
        },
        // Fence: the lease ran out while this claim waited for the lock and another claim took the row.
        (row) => {
          if (row.pending_reference_lease_token === candidate.leaseToken) return true;
          metrics.inc('pending_reference_lease_lost_total');
          return false;
        },
      );
    } catch (error) {
      if (this.isTransient(error)) metrics.inc('pending_reference_transient_errors_total');
      throw error;
    }
    for (const count of onCommit) count();
  }

  isTransient(error: unknown): boolean {
    return classifyInfraError(error).code === FailureCode.TemporarilyUnavailable;
  }
}
