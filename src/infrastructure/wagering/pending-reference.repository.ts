import { randomUUID } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import type {
  ClaimedReference, PendingReferenceCandidate, PendingReferenceStore,
} from '../../application/wagering/pending-reference.reprocessor';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics } from '../observability/metrics';
import { log } from '../observability/logger';
import { runWithLogContext, setLogContext } from '../observability/correlation';
import { levelFor } from '../observability/error-class';
import {
  exec, loadReference, lockWallet, persistOutcome, rehydrateTransaction, setLockTimeout, type Run, type WagerTransactionRow,
} from './wager-persistence';
import { classifyInfraError } from './infra-error';
import { isLockConflict } from '../database/sqlstate';

/**
 * Postgres adapter of the reprocessor's store: lease of due rows (with a fresh lease token per claim),
 * wallet row lock bounded by `lockTimeoutMs`, the lease fence, outcome writes and the outbox.
 */
export class PendingReferenceRepository implements PendingReferenceStore {
  constructor(
    private readonly orm: MikroORM,
    private readonly lockTimeoutMs: number,
  ) {}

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
    try {
      await this.orm.em.fork().transactional(async (em) => {
        const run: Run = (q, p) => exec(em, q, p);
        // Bounded like the submissions: a wallet held by a concurrent writer fails this row as transient
        // (rolled back, no attempt consumed) instead of holding the batch and the lease indefinitely.
        await setLockTimeout(run, this.lockTimeoutMs);
        const wallet = await lockWallet(run, candidate.walletId);
        const found = await run('select * from wager_transactions where id = ? for update', [candidate.id]);
        const [row] = found as unknown as WagerTransactionRow[];
        if (!wallet || !row || row.status !== WagerTransactionStatus.PendingReference) return; // resolved since it was claimed
        // Fence: the lease ran out while this claim waited for the lock and another claim took the row.
        if (row.pending_reference_lease_token !== candidate.leaseToken) {
          metrics.pendingReferenceLeaseLost.inc();
          return;
        }

        onCommit.push(() => metrics.pendingReferenceAttempts.inc());
        const transaction = rehydrateTransaction(row);
        setLogContext({ providerId: transaction.providerId });
        await handle({
          wallet,
          transaction,
          referenceAttempts: Number(row.reference_attempts),
          pendingSince: new Date(row.pending_reference_since as string | Date),
          reversal: await loadReference(run, transaction),
          scheduleRetry: async (attempts, retryAt) => {
            await run('update wager_transactions set reference_attempts = ?, next_reference_attempt_at = ? where id = ?',
              [attempts, retryAt, candidate.id]);
            onCommit.push(() => metrics.pendingReferenceRetries.inc());
          },
          complete: async (entry, events) => {
            await persistOutcome(run, transaction, wallet, entry, now, undefined);
            await enqueueOutbox(run, events);
            const outcome = { kind: transaction.kind, status: transaction.status, failure_code: transaction.failureCode ?? '' };
            onCommit.push(() => metrics.wagerTransactions.inc({ channel: 'worker', ...outcome }));
            // Logged on commit, like the counters: a rolled-back outcome is not a result.
            onCommit.push(() => log('info', 'wager.processed', {
              channel: 'worker', kind: transaction.kind, transactionId: transaction.id, walletId: transaction.walletId,
              providerId: transaction.providerId, status: transaction.status, failureCode: transaction.failureCode,
            }));
            if (transaction.failureCode === FailureCode.ReferenceNotFound) {
              onCommit.push(() => metrics.pendingReferenceExpired.inc());
            }
          },
        });
      });
    } catch (error) {
      // Same lock-conflict count as the submission path (WageringController.recordError), so the metric means
      // one thing whichever channel waited for the wallet lock.
      if (isLockConflict(error)) metrics.walletLockTimeouts.inc();
      const transient = this.isTransient(error);
      if (transient) metrics.pendingReferenceTransientErrors.inc();
      log(levelFor(transient ? 'transient' : 'permanent'), 'pending_reference.attempt_failed', {
        errorClass: transient ? 'transient' : 'permanent',
      });
      throw error;
    }
    for (const count of onCommit) count();
  }

  isTransient(error: unknown): boolean {
    return classifyInfraError(error).code === FailureCode.TemporarilyUnavailable;
  }
}
