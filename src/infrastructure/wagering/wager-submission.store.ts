import type { MikroORM } from '@mikro-orm/postgresql';
import type { Money } from '../../domain/money/money';
import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import { WageringError } from '../../domain/wagering/failure-code';
import type {
  InboxReceipt, StoredSubmission, SubmissionChannel, SubmissionDecision, WagerSubmissionStore,
} from '../../application/wagering/wager-submission';
import { fromCents } from '../database/money-mapper';
import { classifyInfraError } from './infra-error';
import { LedgerWrite } from './ledger-write';
import type { WagerTransactionRow } from './wager-persistence';

/**
 * Postgres adapter of the Wager Submission store. Writes go through Ledger Write (the wallet lock, the ledger
 * entry, the outbox and the FAILED record); the duplicate lookup is plain SQL. No policy lives here.
 */
export class PostgresWagerSubmissionStore implements WagerSubmissionStore {
  private readonly ledger: LedgerWrite;

  constructor(private readonly orm: MikroORM, lockTimeoutMs: number) {
    this.ledger = new LedgerWrite(orm, lockTimeoutMs);
  }

  async apply(
    tx: WagerTransaction, now: Date, channel: SubmissionChannel, decide: SubmissionDecision, inbox?: InboxReceipt,
  ): Promise<{ balance?: Money } | undefined> {
    const written = await this.ledger.submit(tx, now, channel, decide, inbox);
    return written ? { balance: written.balance } : undefined;
  }

  recordFailed(failed: WagerTransaction, now: Date, inbox?: InboxReceipt): Promise<{ balance: Money } | undefined> {
    return this.ledger.recordFailed(failed, now, inbox);
  }

  async findOriginal(tx: WagerTransaction): Promise<StoredSubmission | undefined> {
    const [row] = (await this.orm.em.getConnection().execute(
      `select * from wager_transactions
       where (provider_id = ? and idempotency_key = ?) or (provider_id = ? and external_transaction_id = ?)
       order by (idempotency_key = ?) desc limit 1`,
      [tx.providerId, tx.idempotencyKey, tx.providerId, tx.externalTransactionId, tx.idempotencyKey],
    )) as WagerTransactionRow[];
    if (!row) return undefined;
    const currency = String(row.currency).trim();
    return {
      transactionId: row.id,
      status: row.status,
      failureCode: row.failure_code ?? undefined,
      idempotencyKey: row.idempotency_key,
      payloadHash: row.payload_hash,
      resultBalance: row.result_balance_cents == null ? null : fromCents(row.result_balance_cents, currency),
    };
  }

  classify(error: unknown): WageringError {
    return classifyInfraError(error);
  }
}
