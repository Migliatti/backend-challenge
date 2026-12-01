import { Inject, Injectable, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import type { AppConfig } from '../config';
import { APP_CONFIG } from '../tokens';
import { Money } from '../domain/money/money';
import { Wallet } from '../domain/wallet/wallet';
import { WagerTransaction, WagerTransactionStatus } from '../domain/wallet/wager-transaction';
import { applyTransaction } from '../domain/wagering/apply-transaction';
import { FailureCode } from '../domain/wagering/failure-code';
import { nextPendingReferenceAttempt } from '../domain/wagering/pending-reference';
import { eventsForTransaction } from '../domain/events/integration-event';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics } from '../observability/metrics';

type Run = (q: string, p: unknown[]) => Promise<Record<string, any>[]>;

const toCents = (m: Money): string => m.toString().replace('.', '');
const fromCents = (cents: string | number | bigint, currency: string): Money => {
  const c = BigInt(cents);
  return Money.from(`${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`, currency);
};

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
      const [w] = await run('select * from wallets where id = ? for update', [walletId]);
      const [r] = await run(
        `select * from wager_transactions where id = ? and status = 'PENDING_REFERENCE' and next_attempt_at <= ? for update`,
        [id, now],
      );
      if (!w || !r) return; // already handled by another instance, or no longer due
      const currency = String(w.currency).trim();
      const wallet = Wallet.rehydrate({
        id: w.id, playerId: w.player_id, currency, balance: fromCents(w.balance_cents, currency),
        version: w.version, createdAt: new Date(w.created_at), updatedAt: new Date(w.updated_at),
      });
      const tx = rehydrateTx(r);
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
      await run(
        `update wager_transactions set status = ?, failure_code = ?, processed_at = ?, result_balance_cents = ?,
           reference_transaction_id = ?, next_attempt_at = null where id = ?`,
        [tx.status, tx.failureCode ?? null, tx.processedAt ?? null, toCents(wallet.balance),
          tx.referenceTransactionId ?? null, tx.id],
      );
      if (entry) {
        await run(
          `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency,
             balance_before_cents, balance_after_cents, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [entry.id, entry.walletId, entry.transactionId, entry.direction, toCents(entry.money), entry.money.currency,
            toCents(entry.balanceBefore), toCents(entry.balanceAfter), entry.createdAt],
        );
        await run('update wallets set balance_cents = ?, version = ?, updated_at = ? where id = ?',
          [toCents(wallet.balance), wallet.version, wallet.updatedAt, wallet.id]);
      }
      await enqueueOutbox(run, eventsForTransaction(tx, wallet, entry, { correlationId: tx.idempotencyKey, at: now }));
    });
  }
}

/** Polls every `pendingReferencePollMs` (0 disables). */
@Injectable()
export class PendingReferenceWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly reprocessor: PendingReferenceReprocessor;

  constructor(orm: MikroORM, @Optional() @Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.reprocessor = new PendingReferenceReprocessor(orm);
  }

  onApplicationBootstrap(): void {
    if ((this.config?.pendingReferencePollMs ?? 0) > 0) this.schedule();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.reprocessor.runOnce().catch(() => undefined).finally(() => this.schedule());
    }, this.config.pendingReferencePollMs);
  }
}

function rehydrateTx(r: Record<string, any>): WagerTransaction {
  const currency = String(r.currency).trim();
  return WagerTransaction.rehydrate({
    id: r.id, providerId: r.provider_id, externalTransactionId: r.external_transaction_id,
    idempotencyKey: r.idempotency_key, payloadHash: r.payload_hash, walletId: r.wallet_id, playerId: r.player_id,
    roundId: r.round_id, gameId: r.game_id, kind: r.kind, money: fromCents(r.amount_cents, currency),
    referenceExternalTransactionId: r.reference_external_transaction_id ?? undefined,
    createdAt: new Date(r.created_at), status: r.status,
  });
}

async function loadReference(run: Run, tx: WagerTransaction) {
  const [r] = await run(
    'select * from wager_transactions where provider_id = ? and external_transaction_id = ?',
    [tx.providerId, tx.referenceExternalTransactionId],
  );
  if (!r) return {};
  const reference = rehydrateTx(r);
  const prior = await run(
    `select 1 from wager_transactions where reference_transaction_id = ? and kind = ? and status = 'PROCESSED' limit 1`,
    [reference.id, tx.kind],
  );
  return { reference, alreadyReversed: prior.length > 0 };
}

function exec(em: EntityManager, q: string, p: unknown[]) {
  return em.getConnection().execute(q, p, 'all', em.getTransactionContext());
}
