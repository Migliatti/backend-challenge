import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wallet/wager-transaction';
import { nextPendingReferenceAttempt } from '../../domain/wagering/pending-reference';
import type { DueReference, PendingReferenceStore } from '../../application/wagering/pending-reference.reprocessor';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics } from '../observability/metrics';
import {
  exec, loadReference, lockWallet, persistOutcome, rehydrateTransaction, type Run, type WagerTransactionRow,
} from './wager-persistence';

/**
 * Called inside the submission transaction (wallet row already locked):
 *  - a transaction that just became PENDING_REFERENCE gets its first retry time;
 *  - a transaction that just got PROCESSED makes any reversal waiting on it due now,
 *    so the worker picks it up on its next tick instead of after the backoff.
 */
export async function schedulePendingReference(run: Run, tx: WagerTransaction, now: Date): Promise<void> {
  if (tx.status === WagerTransactionStatus.PendingReference) {
    const next = nextPendingReferenceAttempt({ attempts: 0, createdAt: tx.createdAt, now });
    const at = 'retryAt' in next ? next.retryAt : now;
    await run('update wager_transactions set next_attempt_at = ? where id = ?', [at, tx.id]);
  } else if (tx.status === WagerTransactionStatus.Processed) {
    await run(
      `update wager_transactions set next_attempt_at = ?
       where status = ? and provider_id = ? and reference_external_transaction_id = ?
         and next_attempt_at > ?`,
      [now, WagerTransactionStatus.PendingReference, tx.providerId, tx.externalTransactionId, now],
    );
  }
}

/** Postgres adapter of the reprocessor's store: due lookup, wallet row lock, outcome writes and the outbox. */
export class PendingReferenceRepository implements PendingReferenceStore {
  constructor(private readonly orm: MikroORM) {}

  /** Counts the PENDING_REFERENCE transactions, for the pending-reference gauge. */
  async sampleBacklog(): Promise<void> {
    const [row] = await this.orm.em.getConnection().execute(
      'select count(*) as pending from wager_transactions where status = ?',
      [WagerTransactionStatus.PendingReference],
    );
    metrics.pendingReferenceTransactions.set(Number(row?.pending ?? 0));
  }

  async findDue(now: Date, limit: number): Promise<{ id: string; walletId: string }[]> {
    const rows = (await this.orm.em.getConnection().execute(
      `select id, wallet_id from wager_transactions
       where status = ? and next_attempt_at <= ? order by next_attempt_at limit ?`,
      [WagerTransactionStatus.PendingReference, now, limit],
    )) as { id: string; wallet_id: string }[];
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  withDueReference(
    candidate: { id: string; walletId: string },
    now: Date,
    handle: (due: DueReference) => Promise<void>,
  ): Promise<void> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      const wallet = await lockWallet(run, candidate.walletId);
      const [row] = (await run(
        `select * from wager_transactions where id = ? and status = ? and next_attempt_at <= ? for update`,
        [candidate.id, WagerTransactionStatus.PendingReference, now],
      )) as unknown as WagerTransactionRow[];
      if (!wallet || !row) return; // already handled by another instance, or no longer due
      metrics.pendingReferenceAttempts.inc();

      const transaction = rehydrateTransaction(row);
      await handle({
        wallet,
        transaction,
        pendingAttempts: Number(row.pending_attempts),
        reversal: await loadReference(run, transaction),
        missedLookup: async (attempts, retryAt) => {
          if (retryAt) {
            await run('update wager_transactions set pending_attempts = ?, next_attempt_at = ? where id = ?',
              [attempts, retryAt, candidate.id]);
          } else {
            metrics.pendingReferenceExpired.inc();
          }
        },
        complete: async (entry, events) => {
          await persistOutcome(run, transaction, wallet, entry);
          await enqueueOutbox(run, events);
          metrics.wagerTransactions.inc({
            channel: 'worker',
            kind: transaction.kind,
            status: transaction.status,
            failure_code: transaction.failureCode ?? '',
          });
        },
      });
    });
  }
}
