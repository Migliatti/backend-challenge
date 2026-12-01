import { randomUUID } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import type {
  ClaimedReference, PendingReferenceCandidate, PendingReferenceStore,
} from '../../application/wagering/pending-reference.reprocessor';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics } from '../observability/metrics';
import {
  exec, loadReference, lockWallet, persistOutcome, rehydrateTransaction, setLockTimeout, type Run, type WagerTransactionRow,
} from './wager-persistence';
import { classifyInfraError } from './infra-error';

/**
 * Postgres adapter of the reprocessor's store: lease of due rows (with a fresh lease token per claim),
 * wallet row lock bounded by `lockTimeoutMs`, the lease fence, outcome writes and the outbox.
 */
export class PendingReferenceRepository implements PendingReferenceStore {
  constructor(
    private readonly orm: MikroORM,
    private readonly lockTimeoutMs: number,
  ) {}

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
          metrics.inc('pending_reference_lease_lost_total');
          return;
        }

        const transaction = rehydrateTransaction(row);
        await handle({
          wallet,
          transaction,
          referenceAttempts: Number(row.reference_attempts),
          pendingSince: new Date(row.pending_reference_since as string | Date),
          reversal: await loadReference(run, transaction),
          scheduleRetry: async (attempts, retryAt) => {
            await run('update wager_transactions set reference_attempts = ?, next_reference_attempt_at = ? where id = ?',
              [attempts, retryAt, candidate.id]);
            onCommit.push(() => metrics.inc('pending_reference_retries_total'));
          },
          complete: async (entry, events) => {
            await persistOutcome(run, transaction, wallet, entry, now, undefined);
            await enqueueOutbox(run, events);
            if (transaction.failureCode === FailureCode.ReferenceNotFound) {
              onCommit.push(() => metrics.inc('pending_reference_expired_total'));
            }
          },
        });
      });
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
