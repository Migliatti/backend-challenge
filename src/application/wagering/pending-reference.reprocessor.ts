import type { MikroORM } from '@mikro-orm/postgresql';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wallet/wager-transaction';
import { applyTransaction } from '../../domain/wagering/apply-transaction';
import { FailureCode } from '../../domain/wagering/failure-code';
import { nextPendingReferenceAttempt } from '../../domain/wagering/pending-reference';
import { eventsForTransaction } from '../../domain/events/integration-event';
import { enqueueOutbox } from '../../infrastructure/outbox/outbox.publisher';
import { metrics } from '../../infrastructure/observability/metrics';
import {
  exec, loadReference, lockWallet, persistOutcome, rehydrateTransaction, type Run, type WagerTransactionRow,
} from '../../infrastructure/wagering/wager-persistence';

/**
 * Called inside the submission transaction (wallet row already locked):
 *  - a transaction that just became PENDING_REFERENCE gets its first retry time;
 *  - a transaction that just got PROCESSED makes any reversal waiting on it due now,
 *    so the worker picks it up on its next tick instead of after the backoff.
 */
export async function schedulePendingReference(run: Run, tx: WagerTransaction, now: Date): Promise<void> {
  if (tx.status === WagerTransactionStatus.PendingReference) {
    const d = nextPendingReferenceAttempt({ attempts: 0, createdAt: tx.createdAt, now });
    const at = 'retryAt' in d ? d.retryAt : now;
    await run('update wager_transactions set next_attempt_at = ? where id = ?', [at, tx.id]);
  } else if (tx.status === WagerTransactionStatus.Processed) {
    await run(
      `update wager_transactions set next_attempt_at = ?
       where status = 'PENDING_REFERENCE' and provider_id = ? and reference_external_transaction_id = ?
         and next_attempt_at > ?`,
      [now, tx.providerId, tx.externalTransactionId, now],
    );
  }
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
    private readonly orm: MikroORM,
    private readonly batchSize = 50,
  ) {}

  /** Processes up to `batchSize` due rows; returns how many were examined. */
  async runOnce(now: Date = new Date()): Promise<number> {
    const due = await this.orm.em.getConnection().execute(
      `select id, wallet_id from wager_transactions
       where status = 'PENDING_REFERENCE' and next_attempt_at <= ? order by next_attempt_at limit ?`,
      [now, this.batchSize],
    );
    for (const row of due) await this.reprocess(row.id, row.wallet_id, now);
    return due.length;
  }

  private async reprocess(id: string, walletId: string, now: Date): Promise<void> {
    await this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      const wallet = await lockWallet(run, walletId);
      const [r] = (await run(
        `select * from wager_transactions where id = ? and status = 'PENDING_REFERENCE' and next_attempt_at <= ? for update`,
        [id, now],
      )) as unknown as WagerTransactionRow[];
      if (!wallet || !r) return; // already handled by another instance, or no longer due
      const tx = rehydrateTransaction(r);
      const reversal = await loadReference(run, tx);

      if (!reversal.reference) {
        const attempts = Number(r.pending_attempts) + 1;
        const d = nextPendingReferenceAttempt({ attempts, createdAt: tx.createdAt, now });
        metrics.inc('pending_reference_retries_total');
        if ('retryAt' in d) {
          await run('update wager_transactions set pending_attempts = ?, next_attempt_at = ? where id = ?',
            [attempts, d.retryAt, id]);
          return;
        }
        tx.reject(FailureCode.ReferenceNotFound, now);
      }

      const { entry } = reversal.reference ? applyTransaction(wallet, tx, { at: now, ...reversal }) : {};
      await persistOutcome(run, tx, wallet, entry);
      await enqueueOutbox(run, eventsForTransaction(tx, wallet, entry, { correlationId: tx.idempotencyKey, at: now }));
    });
  }
}
