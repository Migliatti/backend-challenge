import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import type { Money } from '../../domain/money/money';
import { WagerTransaction, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { firstRetryAt, type PendingReferencePolicy } from '../../domain/wagering/pending-reference';
import { applyTransaction } from '../../domain/wagering/apply-transaction';
import { FailureCode, WageringError, discloseBalanceFor } from '../../domain/wagering/failure-code';
import { WagerTransactionRejected, eventsForTransaction } from '../../domain/events/integration-event';
import { fromCents, toCents } from '../database/money-mapper';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { classifyInfraError } from './infra-error';
import type { Channel } from '../observability/metrics';
import {
  exec, loadReference, lockWallet, persistOutcome, setLockTimeout, type Run, type WagerTransactionRow,
} from './wager-persistence';

export interface SubmissionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  /** Absent for WALLET_NOT_FOUND: no balance is disclosed for a wallet the caller may not own. */
  balance?: Money;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
}

/** Inbox key for submissions arriving from a queue consumer. */
export interface InboxReceipt {
  consumerName: string;
  messageId: string;
}

/**
 * Atomic processing of a submitted wager transaction (BET, WIN, LOSS, REFUND,
 * ROLLBACK) under the wallet row lock. Idempotency is enforced by the unique
 * index on (provider_id, idempotency_key) (+ provider/external unique): the insert uses
 * ON CONFLICT DO NOTHING, so a concurrent duplicate blocks on the index until
 * the first commits, then falls through to the replay/conflict lookup.
 * A permanent (non-transient, unclassified) error rolls the work back and is
 * then recorded as a terminal FAILED transaction in a separate SQL transaction.
 */
@Injectable()
export class WageringRepository {
  private readonly lockTimeoutMs: number;
  private readonly pendingPolicy: PendingReferencePolicy;

  constructor(
    private readonly orm: MikroORM,
    @Inject(APP_CONFIG) config: Pick<AppConfig, 'wagerLockTimeoutMs' | 'pendingReferencePolicy'>,
  ) {
    this.lockTimeoutMs = config.wagerLockTimeoutMs;
    this.pendingPolicy = config.pendingReferencePolicy;
  }

  async submitTransaction(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult> {
    let fresh: SubmissionResult | undefined;
    try {
      fresh = await this.process(tx, now, inbox);
    } catch (err) {
      if (classifyInfraError(err).code !== FailureCode.PermanentProcessingError) throw err;
      fresh = await this.recordFailed(tx, now, inbox).catch(() => { throw err; });
    }
    return fresh ?? this.resolveDuplicate(tx);
  }

  /** Domain rule application; protected so tests can inject a permanent failure. */
  protected apply(...args: Parameters<typeof applyTransaction>) {
    return applyTransaction(...args);
  }

  private process(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult | undefined> {
    // A queue message always carries its inbox receipt; an HTTP submission never does.
    const channel: Channel = inbox ? 'sqs' : 'http';
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      await setLockTimeout(run, this.lockTimeoutMs);
      const wallet = await lockWallet(run, tx.walletId, channel);
      // Unknown wallet: born REJECTED so the row can satisfy the schema rule that only
      // WALLET_NOT_FOUND rejections may reference a missing wallet. No lock, balance or ledger involved.
      if (!wallet) tx.reject(FailureCode.WalletNotFound, now);
      if (inbox) {
        // Same SQL transaction as the effects below: a redelivered message finds its row and replays.
        const fresh = await run(
          `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
           values (?, ?, ?, ?, ?) on conflict do nothing returning message_id`,
          [inbox.consumerName, inbox.messageId, tx.payloadHash, now, now],
        );
        if (fresh.length === 0) return undefined;
      }
      const inserted = await run(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, reference_external_transaction_id,
           status, failure_code, processed_at, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict do nothing returning id`,
        [tx.id, tx.providerId, tx.externalTransactionId, tx.idempotencyKey, tx.payloadHash, tx.walletId, tx.playerId,
          tx.roundId, tx.gameId, tx.kind, toCents(tx.money), tx.money.currency,
          tx.referenceExternalTransactionId ?? null, tx.status, tx.failureCode ?? null, tx.processedAt ?? null,
          tx.createdAt],
      );
      if (inserted.length === 0) return undefined; // duplicate: resolved below, outside this tx

      if (!wallet) {
        await persistOutcome(run, tx, undefined, undefined, now, undefined);
        await enqueueOutbox(run, [WagerTransactionRejected.from(tx, { correlationId: tx.idempotencyKey, at: now })]);
        return {
          transactionId: tx.id, status: tx.status, balance: undefined, failureCode: tx.failureCode,
          idempotentReplay: false,
        } satisfies SubmissionResult;
      }
      const reversal = await loadReference(run, tx);
      const { entry } = this.apply(wallet, tx, { at: now, ...reversal });
      const retryAt = tx.status === WagerTransactionStatus.PendingReference ? firstRetryAt(now, this.pendingPolicy) : undefined;
      await persistOutcome(run, tx, wallet, entry, now, retryAt);
      await enqueueOutbox(run, eventsForTransaction(tx, wallet, entry, { correlationId: tx.idempotencyKey, at: now }));
      return {
        transactionId: tx.id, status: tx.status,
        balance: discloseBalanceFor(tx.failureCode) ? wallet.balance : undefined,
        failureCode: tx.failureCode,
        idempotentReplay: false,
      } satisfies SubmissionResult;
    });
  }

  /**
   * README 6.3: FAILED = permanent infrastructure error (terminal, auditable).
   * Runs after the processing transaction rolled back, so no balance/ledger effect;
   * returns undefined when the row already exists (resolved as a duplicate).
   */
  private recordFailed(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult | undefined> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      await setLockTimeout(run, this.lockTimeoutMs);
      const [w] = await run('select balance_cents, currency from wallets where id = ?', [tx.walletId]);
      if (!w) return undefined;
      const failed = WagerTransaction.rehydrate({ ...stateOf(tx), status: WagerTransactionStatus.Pending });
      failed.fail(FailureCode.PermanentProcessingError, now);
      const inserted = await run(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, reference_external_transaction_id,
           status, failure_code, processed_at, result_balance_cents, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict do nothing returning id`,
        [tx.id, tx.providerId, tx.externalTransactionId, tx.idempotencyKey, tx.payloadHash, tx.walletId, tx.playerId,
          tx.roundId, tx.gameId, tx.kind, toCents(tx.money), tx.money.currency,
          tx.referenceExternalTransactionId ?? null, failed.status, failed.failureCode, failed.processedAt,
          String(w.balance_cents), tx.createdAt],
      );
      if (inserted.length === 0) return undefined;
      if (inbox) {
        await run(
          `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
           values (?, ?, ?, ?, ?) on conflict do nothing`,
          [inbox.consumerName, inbox.messageId, tx.payloadHash, now, now],
        );
      }
      return {
        transactionId: tx.id, status: failed.status, failureCode: failed.failureCode, idempotentReplay: false,
        balance: fromCents(String(w.balance_cents), String(w.currency).trim()),
      } satisfies SubmissionResult;
    });
  }

  private async resolveDuplicate(tx: WagerTransaction): Promise<SubmissionResult> {
    const [row] = (await this.orm.em.getConnection().execute(
      `select * from wager_transactions
       where (provider_id = ? and idempotency_key = ?) or (provider_id = ? and external_transaction_id = ?)
       order by (idempotency_key = ?) desc limit 1`,
      [tx.providerId, tx.idempotencyKey, tx.providerId, tx.externalTransactionId, tx.idempotencyKey],
    )) as WagerTransactionRow[];
    if (!row) throw new WageringError(FailureCode.TemporarilyUnavailable, 'Duplicate vanished; retry');
    if (row.idempotency_key !== tx.idempotencyKey || row.payload_hash !== tx.payloadHash)
      throw new WageringError(FailureCode.IdempotencyConflict, 'Idempotency-Key already used with a different payload');
    const currency = String(row.currency).trim();
    const disclosed = discloseBalanceFor(row.failure_code);
    if (row.result_balance_cents == null && disclosed)
      throw new WageringError(FailureCode.TemporarilyUnavailable, 'Original request still in flight; retry');
    return {
      transactionId: row.id,
      status: row.status,
      balance: disclosed ? fromCents(row.result_balance_cents as string | number, currency) : undefined,
      failureCode: row.failure_code ?? undefined,
      idempotentReplay: true,
    };
  }
}

function stateOf(tx: WagerTransaction) {
  return {
    id: tx.id, providerId: tx.providerId, externalTransactionId: tx.externalTransactionId,
    idempotencyKey: tx.idempotencyKey, payloadHash: tx.payloadHash, walletId: tx.walletId, playerId: tx.playerId,
    roundId: tx.roundId, gameId: tx.gameId, kind: tx.kind, money: tx.money,
    referenceExternalTransactionId: tx.referenceExternalTransactionId, createdAt: tx.createdAt,
  };
}
