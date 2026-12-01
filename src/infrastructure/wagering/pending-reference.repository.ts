import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { PendingReferencePolicy } from '../../domain/wagering/pending-reference';
import type { ClaimedReference, PendingReferenceStore } from '../../application/wagering/pending-reference.reprocessor';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics } from '../observability/metrics';
import {
  exec, loadReference, lockWallet, persistOutcome, rehydrateTransaction, type Run, type WagerTransactionRow,
} from './wager-persistence';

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

/** Postgres adapter of the reprocessor's store: lease of due rows, wallet row lock, outcome writes and the outbox. */
export class PendingReferenceRepository implements PendingReferenceStore {
  constructor(
    private readonly orm: MikroORM,
    private readonly policy: PendingReferencePolicy,
  ) {}

  async claimDue(now: Date, leaseUntil: Date, limit: number): Promise<{ id: string; walletId: string }[]> {
    const rows = (await this.orm.em.getConnection().execute(
      `update wager_transactions set next_reference_attempt_at = ?
        where id in (
          select id from wager_transactions
           where status = ? and next_reference_attempt_at <= ?
           order by next_reference_attempt_at limit ? for update skip locked)
        returning id, wallet_id`,
      [leaseUntil, WagerTransactionStatus.PendingReference, now, limit],
    )) as { id: string; wallet_id: string }[];
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  withClaimedReference(
    candidate: { id: string; walletId: string },
    now: Date,
    handle: (claimed: ClaimedReference) => Promise<void>,
  ): Promise<void> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      const wallet = await lockWallet(run, candidate.walletId);
      const [row] = (await run(
        'select * from wager_transactions where id = ? and status = ? for update',
        [candidate.id, WagerTransactionStatus.PendingReference],
      )) as unknown as WagerTransactionRow[];
      if (!wallet || !row) return; // resolved by another instance since it was claimed

      const transaction = rehydrateTransaction(row);
      await handle({
        wallet,
        transaction,
        referenceAttempts: Number(row.reference_attempts),
        pendingSince: new Date(row.pending_reference_since as string | Date),
        reversal: await loadReference(run, transaction),
        missedLookup: async (attempts, retryAt) => {
          metrics.inc('pending_reference_retries_total');
          if (retryAt) {
            await run('update wager_transactions set reference_attempts = ?, next_reference_attempt_at = ? where id = ?',
              [attempts, retryAt, candidate.id]);
          } else {
            // Giving up: the row stays PENDING_REFERENCE until `complete` rejects it, so keep its schedule.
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
  }
}
