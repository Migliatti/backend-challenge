import { Injectable } from '@nestjs/common';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { Money } from '../domain/money/money';
import { Wallet } from '../domain/wallet/wallet';
import { WagerTransaction, WagerTransactionStatus } from '../domain/wallet/wager-transaction';
import { applyTransaction } from '../domain/wagering/apply-transaction';
import { FailureCode, WageringError } from '../domain/wagering/failure-code';
import { eventsForTransaction } from '../domain/events/integration-event';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { schedulePendingReference } from './pending-reference.reprocessor';

export interface SubmissionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: Money;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
}

/** Inbox key for submissions arriving from a queue consumer. */
export interface InboxReceipt {
  consumerName: string;
  messageId: string;
}

const toCents =(m: Money): string => m.toString().replace('.', '');
const fromCents = (cents: string | number | bigint, currency: string): Money => {
  const c = BigInt(cents);
  return Money.from(`${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`, currency);
};

/**
 * Atomic BET processing. Idempotency is enforced by the unique index on
 * idempotency_key (+ provider/external unique): the insert uses
 * ON CONFLICT DO NOTHING, so a concurrent duplicate blocks on the index until
 * the first commits, then falls through to the replay/conflict lookup.
 */
@Injectable()
export class WageringRepository {
  constructor(private readonly orm: MikroORM) {}

  async submitBet(tx: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<SubmissionResult> {
    const fresh = await this.orm.em.fork().transactional(async (em) => {
      const run = (q: string, p: unknown[]) => exec(em, q, p);
      const [w] = await run('select * from wallets where id = ? for update', [tx.walletId]);
      if (!w) throw new WageringError(FailureCode.WalletNotFound, 'Wallet not found');
      if (inbox) {
        // Same SQL transaction as the effects below: a redelivered message finds its row and replays.
        const fresh = await run(
          `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
           values (?, ?, ?, ?, ?) on conflict do nothing returning message_id`,
          [inbox.consumerName, inbox.messageId, tx.payloadHash, now, now],
        );
        if (fresh.length === 0) return undefined;
      }
      const currency = String(w.currency).trim();
      const wallet = Wallet.rehydrate({
        id: w.id, playerId: w.player_id, currency, balance: fromCents(w.balance_cents, currency),
        version: w.version, createdAt: new Date(w.created_at), updatedAt: new Date(w.updated_at),
      });

      const inserted = await run(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, reference_external_transaction_id,
           status, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict do nothing returning id`,
        [tx.id, tx.providerId, tx.externalTransactionId, tx.idempotencyKey, tx.payloadHash, tx.walletId, tx.playerId,
          tx.roundId, tx.gameId, tx.kind, toCents(tx.money), tx.money.currency,
          tx.referenceExternalTransactionId ?? null, tx.status, tx.createdAt],
      );
      if (inserted.length === 0) return undefined; // duplicate: resolved below, outside this tx

      const reversal = await this.loadReference(run, tx);
      const { entry } = applyTransaction(wallet, tx, { at: now, ...reversal });
      await run(
        `update wager_transactions set status = ?, failure_code = ?, processed_at = ?, result_balance_cents = ?,
           reference_transaction_id = ? where id = ?`,
        [tx.status, tx.failureCode ?? null, tx.processedAt ?? null, toCents(wallet.balance),
          tx.referenceTransactionId ?? null, tx.id],
      );
      await schedulePendingReference(run, tx, now);
      if (entry) {
        await run(
          `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency,
             balance_before_cents, balance_after_cents, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [entry.id, entry.walletId, entry.transactionId, entry.direction, toCents(entry.money), entry.money.currency,
            toCents(entry.balanceBefore), toCents(entry.balanceAfter), entry.createdAt],
        );
        const updated = await run(
          `update wallets set balance_cents = ?, version = ?, updated_at = ? where id = ? and version = ? returning id`,
          [toCents(wallet.balance), wallet.version, wallet.updatedAt, wallet.id, wallet.version - 1],
        );
        if (updated.length !== 1) throw new WageringError(FailureCode.TransientFailure, 'Concurrent wallet update');
      }
      await enqueueOutbox(run, eventsForTransaction(tx, wallet, entry, { correlationId: tx.idempotencyKey, at: now }));
      return {
        transactionId: tx.id, status: tx.status, balance: wallet.balance, failureCode: tx.failureCode,
        idempotentReplay: false,
      } satisfies SubmissionResult;
    });
    return fresh ?? this.resolveDuplicate(tx);
  }

  /**
   * REFUND/ROLLBACK: resolves the reference by (providerId, referenceExternalTransactionId)
   * and whether it was already reversed by the same kind. Runs under the wallet lock,
   * which serializes reversals of the same wallet; the partial unique index
   * wager_transactions_reversal_once_uq is the database-level guarantee.
   */
  private async loadReference(
    run: (q: string, p: unknown[]) => Promise<Record<string, any>[]>,
    tx: WagerTransaction,
  ): Promise<{ reference?: WagerTransaction; alreadyReversed?: boolean }> {
    if (!tx.referenceExternalTransactionId) return {};
    const [r] = await run(
      `select * from wager_transactions where provider_id = ? and external_transaction_id = ?`,
      [tx.providerId, tx.referenceExternalTransactionId],
    );
    if (!r) return {};
    const currency = String(r.currency).trim();
    const reference = WagerTransaction.rehydrate({
      id: r.id, providerId: r.provider_id, externalTransactionId: r.external_transaction_id,
      idempotencyKey: r.idempotency_key, payloadHash: r.payload_hash, walletId: r.wallet_id, playerId: r.player_id,
      roundId: r.round_id, gameId: r.game_id, kind: r.kind, money: fromCents(r.amount_cents, currency),
      referenceExternalTransactionId: r.reference_external_transaction_id ?? undefined,
      createdAt: new Date(r.created_at), status: r.status,
    });
    const prior = await run(
      `select 1 from wager_transactions where reference_transaction_id = ? and kind = ? and status = 'PROCESSED' limit 1`,
      [reference.id, tx.kind],
    );
    return { reference, alreadyReversed: prior.length > 0 };
  }

  private async resolveDuplicate(tx: WagerTransaction): Promise<SubmissionResult> {
    const [row] = await this.orm.em.getConnection().execute(
      `select * from wager_transactions where idempotency_key = ? or (provider_id = ? and external_transaction_id = ?)
       order by (idempotency_key = ?) desc limit 1`,
      [tx.idempotencyKey, tx.providerId, tx.externalTransactionId, tx.idempotencyKey],
    );
    if (!row) throw new WageringError(FailureCode.TransientFailure, 'Duplicate vanished; retry');
    if (row.idempotency_key !== tx.idempotencyKey || row.payload_hash !== tx.payloadHash)
      throw new WageringError(FailureCode.IdempotencyConflict, 'Idempotency-Key already used with a different payload');
    const currency = String(row.currency).trim();
    if (row.result_balance_cents == null)
      throw new WageringError(FailureCode.TransientFailure, 'Original request still in flight; retry');
    return {
      transactionId: row.id,
      status: row.status,
      balance: fromCents(row.result_balance_cents, currency),
      failureCode: row.failure_code ?? undefined,
      idempotentReplay: true,
    };
  }
}

function exec(em: EntityManager, q: string, p: unknown[]) {
  return em.getConnection().execute(q, p, 'all', em.getTransactionContext());
}
