import { randomUUID } from 'node:crypto';
import type { MikroORM } from '@mikro-orm/postgresql';
import { DEFAULT_WAGER_LOCK_TIMEOUT_MS } from '../../config';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { PendingReferencePolicy } from '../../domain/wagering/pending-reference';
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

const FINAL_STATUSES: ReadonlySet<WagerTransactionStatus> = new Set([
  WagerTransactionStatus.Processed, WagerTransactionStatus.Rejected, WagerTransactionStatus.Failed,
]);

/**
 * Called inside the transaction that gave `tx` a final outcome: any reversal waiting on it becomes due now,
 * so the worker picks it up on its next tick instead of after the backoff. A reference that arrives
 * PROCESSED lets the dependent apply; one that arrives REJECTED or FAILED ends the dependent at once with
 * REFERENCE_KIND_INVALID.
 */
export async function wakePendingDependents(run: Run, tx: WagerTransaction, now: Date): Promise<void> {
  if (!FINAL_STATUSES.has(tx.status)) return;
  await run(
    `update wager_transactions set next_reference_attempt_at = ?
     where status = ? and provider_id = ? and reference_external_transaction_id = ?
       and next_reference_attempt_at > ?`,
    [now, WagerTransactionStatus.PendingReference, tx.providerId, tx.externalTransactionId, now],
  );
}

/**
 * Postgres adapter of the reprocessor's store: lease of due rows (with a fresh lease token per claim),
 * wallet row lock bounded by `lockTimeoutMs`, the lease fence, outcome writes and the outbox.
 */
export class PendingReferenceRepository implements PendingReferenceStore {
  constructor(
    private readonly orm: MikroORM,
    private readonly policy: PendingReferencePolicy,
    private readonly lockTimeoutMs = DEFAULT_WAGER_LOCK_TIMEOUT_MS,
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
          missedLookup: async (attempts, retryAt) => {
            if (retryAt) {
              metrics.inc('pending_reference_retries_total');
              await run('update wager_transactions set reference_attempts = ?, next_reference_attempt_at = ? where id = ?',
                [attempts, retryAt, candidate.id]);
            } else {
              // Giving up: the row stays PENDING_REFERENCE until `complete` rejects it, so keep its schedule.
              metrics.inc('pending_reference_expired_total');
              await run('update wager_transactions set reference_attempts = ? where id = ?', [attempts, candidate.id]);
            }
          },
          complete: async (entry, events) => {
            await persistOutcome(run, transaction, wallet, entry, now, this.policy);
            await wakePendingDependents(run, transaction, now);
            await enqueueOutbox(run, events);
          },
        });
      });
    } catch (error) {
      if (this.isTransient(error)) metrics.inc('pending_reference_transient_errors_total');
      throw error;
    }
  }

  isTransient(error: unknown): boolean {
    return classifyInfraError(error).code === FailureCode.TemporarilyUnavailable;
  }
}
