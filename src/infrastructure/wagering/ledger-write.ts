import type { MikroORM } from '@mikro-orm/postgresql';
import type { Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { WagerTransaction, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { eventsForTransaction, WagerTransactionRejected } from '../../domain/events/integration-event';
import { FailureCode, WageringError, discloseBalanceFor } from '../../domain/wagering/failure-code';
import { fromCents, toCents } from '../database/money-mapper';
import { enqueueOutbox } from '../outbox/outbox.publisher';
import { metrics, type Channel } from '../observability/metrics';
import {
  exec, setLockTimeout, type Run, type WagerTransactionRow, type WalletRow,
} from './wager-persistence';

/**
 * Ledger Write: the only code that applies a wager transaction to a wallet. Every ledger writer passes a
 * decision callback that mutates the in-memory domain objects and returns an outcome; this module does the
 * rest in one SQL transaction, in this order:
 *
 *   1. lock_timeout, then the wallet row lock (`for update`), timed per channel; the resolve path also
 *      re-reads its row
 *   2. the optional guard on that row (a lease fence), the inbox insert (submit path only)
 *   3. the reference of a REFUND/ROLLBACK/WIN, loaded under the lock
 *   4. the decision, which applies the domain rule
 *   5. the transaction row (insert for a submission, update or reschedule for a pending row), the ledger
 *      entry, and the wallet with its version check
 *   6. the outbox events, built from the final state of the transaction and wallet
 *
 * Callers never read or set `version`: the domain bumps it and this module checks it. Every call names the
 * channel it came from (`http`, `sqs`, `worker`), which labels the wallet lock wait.
 *
 * `recordFailed` is the one other write: a submission that failed permanently is stored as FAILED in its own
 * transaction, with the same row insert and no effect on the wallet.
 */

/** Inbox key of a message from a queue consumer. */
export interface InboxKey {
  consumerName: string;
  messageId: string;
}

/** What a decision did. The status and the balance are already on the domain objects it mutated. */
export interface LedgerOutcome {
  /** The ledger entry the rule produced, if it moved the balance. */
  entry?: WalletLedgerEntry;
  /** First retry instant of a transaction that is (or stays) PENDING_REFERENCE. */
  retryAt?: Date;
  /** Failed reference lookups so far. Written with `retryAt` when a locked pending row is rescheduled. */
  referenceAttempts?: number;
}

/** What a submission's decision sees. `wallet` is undefined when the wallet does not exist. */
export interface LedgerContext {
  readonly wallet: Wallet | undefined;
  readonly transaction: WagerTransaction;
  /** REFUND/ROLLBACK/WIN: the reference and whether it was already reversed, loaded under the lock. */
  readonly reversal: { reference?: WagerTransaction; alreadyReversed?: boolean };
}

/** What a pending row's decision sees: the wallet exists and the row is still PENDING_REFERENCE. */
export interface ResolveContext extends LedgerContext {
  readonly wallet: Wallet;
  /** Failed reference lookups stored on the row. */
  readonly referenceAttempts: number;
  /** When the transaction became PENDING_REFERENCE. */
  readonly pendingSince: Date;
}

/**
 * Checked on the locked row before the decision; false skips the row untouched (nothing is written).
 * It runs under the wallet lock, so the answer holds until the transaction commits.
 */
export type LedgerGuard = (row: WagerTransactionRow) => boolean;

export interface SubmittedTransaction {
  transaction: WagerTransaction;
  /** The wallet balance, when the transaction's failure code discloses it. */
  balance?: Money;
}

export class LedgerWrite {
  constructor(private readonly orm: MikroORM, private readonly lockTimeoutMs: number) {}

  /**
   * Applies a new wager transaction. Returns undefined when the transaction or the inbox message already
   * exists: the duplicate is resolved by the caller, outside this SQL transaction.
   */
  submit(
    tx: WagerTransaction,
    now: Date,
    channel: Channel,
    decide: (ctx: LedgerContext) => LedgerOutcome | Promise<LedgerOutcome>,
    inbox?: InboxKey,
  ): Promise<SubmittedTransaction | undefined> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      await setLockTimeout(run, this.lockTimeoutMs);
      const wallet = await lockWallet(run, tx.walletId, channel);
      if (inbox) {
        // Same SQL transaction as the effects below: a redelivered message finds its row and stops here.
        const fresh = await run(
          `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
           values (?, ?, ?, ?, ?) on conflict do nothing returning message_id`,
          [inbox.consumerName, inbox.messageId, tx.payloadHash, now, now],
        );
        if (fresh.length === 0) return undefined;
      }
      // The row is not inserted yet, so a reference to the transaction's own external id would not be found.
      // It resolves to the transaction itself, as it did when the row was inserted first: never PROCESSED,
      // so the rule rejects it with REFERENCE_KIND_INVALID instead of parking it as PENDING_REFERENCE.
      // A duplicate by idempotency key or external id is only known at the insert below, so the decision runs in
      // memory and the reference lookup reads the database first, for nothing: the insert then conflicts and this returns undefined.
      // No transaction, ledger, wallet or outbox row is written for it (an inbox row, when given, is the only write,
      // as on the path it replaces). The caller resolves the original as a replay.
      const reversal = !wallet ? {}
        : tx.referenceExternalTransactionId === tx.externalTransactionId
          ? { reference: tx, alreadyReversed: false }
          : await loadReference(run, tx);
      const outcome = await decide({ wallet, transaction: tx, reversal });
      const entry = wallet ? outcome.entry : undefined;

      // The row is written once, with its final state. An unknown wallet must already be REJECTED here
      // (the database accepts a missing wallet only for that rejection), which is why the decision runs first.
      const disclosed = disclosedBalance(wallet, tx);
      const inserted = await insertTransaction(run, tx, {
        balance: disclosed,
        retryAt: scheduleOf(tx, outcome.retryAt),
        pendingSince: tx.status === WagerTransactionStatus.PendingReference ? now : null,
      });
      if (!inserted) return undefined; // duplicate: resolved by the caller, outside this transaction
      // Note on the reversal insert above: ON CONFLICT DO NOTHING with no target also swallows a conflict on the
      // partial index wager_transactions_reversal_once_uq, so a second PROCESSED reversal of one reference would
      // look like a duplicate here. That cannot happen for a valid reversal. The reference must belong to the
      // same wallet (referenceViolation), so every reversal of it takes the same wallet lock; the second one
      // reads the first's committed PROCESSED reversal through loadReference and is rejected as
      // REFERENCE_ALREADY_REVERSED before it reaches this insert.

      await writeEntry(run, wallet, entry);
      await enqueueOutbox(run, wallet
        ? eventsForTransaction(tx, wallet, entry, { correlationId: tx.idempotencyKey, at: now })
        : [WagerTransactionRejected.from(tx, { correlationId: tx.idempotencyKey, at: now })]);
      return { transaction: tx, balance: disclosed };
    });
  }

  /**
   * Records a submission that failed permanently (README 6.3) as FAILED, in its own SQL transaction: no ledger
   * entry, no outbox event, and the balance the failure discloses. Runs after the processing transaction rolled
   * back. Returns undefined when the wallet does not exist or the transaction or inbox message already exists.
   */
  recordFailed(failed: WagerTransaction, now: Date, inbox?: InboxKey): Promise<{ balance: Money } | undefined> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      await setLockTimeout(run, this.lockTimeoutMs);
      const [w] = await run('select balance_cents, currency from wallets where id = ?', [failed.walletId]);
      if (!w) return undefined;
      const balance = fromCents(String(w.balance_cents), String(w.currency).trim());
      const inserted = await insertTransaction(run, failed, { balance, retryAt: null, pendingSince: null });
      if (!inserted) return undefined;
      if (inbox) {
        await run(
          `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
           values (?, ?, ?, ?, ?) on conflict do nothing`,
          [inbox.consumerName, inbox.messageId, failed.payloadHash, now, now],
        );
      }
      return { balance };
    });
  }

  /**
   * Decides one PENDING_REFERENCE transaction under its wallet's lock. Does nothing when the row was resolved
   * since it was claimed or when the guard refuses it. A decision that leaves the row PENDING_REFERENCE only
   * reschedules it (no status change, no ledger entry, no events).
   */
  resolve(
    target: { id: string; walletId: string },
    now: Date,
    channel: Channel,
    decide: (ctx: ResolveContext) => LedgerOutcome | Promise<LedgerOutcome>,
    guard?: LedgerGuard,
  ): Promise<void> {
    return this.orm.em.fork().transactional(async (em) => {
      const run: Run = (q, p) => exec(em, q, p);
      await setLockTimeout(run, this.lockTimeoutMs);
      const wallet = await lockWallet(run, target.walletId, channel);
      const [row] = (await run('select * from wager_transactions where id = ? for update', [target.id])) as unknown as WagerTransactionRow[];
      if (!wallet || !row || row.status !== WagerTransactionStatus.PendingReference) return;
      if (guard && !guard(row)) return;

      const tx = rehydrateTransaction(row);
      const outcome = await decide({
        wallet,
        transaction: tx,
        reversal: await loadReference(run, tx),
        referenceAttempts: Number(row.reference_attempts),
        pendingSince: new Date(row.pending_reference_since as string | Date),
      });

      if (tx.status === WagerTransactionStatus.PendingReference) {
        if (outcome.retryAt) {
          await run('update wager_transactions set reference_attempts = ?, next_reference_attempt_at = ? where id = ?',
            [outcome.referenceAttempts ?? Number(row.reference_attempts), outcome.retryAt, tx.id]);
        }
        return;
      }
      const disclosed = disclosedBalance(wallet, tx);
      await run(
        `update wager_transactions set status = ?, failure_code = ?, processed_at = ?, result_balance_cents = ?,
           reference_transaction_id = ?, next_reference_attempt_at = ? where id = ?`,
        [tx.status, tx.failureCode ?? null, tx.processedAt ?? null, disclosed ? toCents(disclosed) : null,
          tx.referenceTransactionId ?? null, null, tx.id],
      );
      await writeEntry(run, wallet, outcome.entry);
      await enqueueOutbox(run, eventsForTransaction(tx, wallet, outcome.entry, { correlationId: tx.idempotencyKey, at: now }));
    });
  }
}

/** The wallet balance a transaction's result discloses; none for a missing wallet or a non-disclosing failure. */
function disclosedBalance(wallet: Wallet | undefined, tx: WagerTransaction): Money | undefined {
  return wallet && discloseBalanceFor(tx.failureCode) ? wallet.balance : undefined;
}

/**
 * The transaction row, written once with its final state (submissions and FAILED records share this insert).
 * `ON CONFLICT DO NOTHING` is the idempotency guard: false means the row already exists. `placed` carries what
 * depends on the caller: the disclosed balance, the retry instant and the pending-since instant.
 */
async function insertTransaction(
  run: Run,
  tx: WagerTransaction,
  placed: { balance?: Money; retryAt: Date | null; pendingSince: Date | null },
): Promise<boolean> {
  const inserted = await run(
    `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
       wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, reference_external_transaction_id,
       status, failure_code, processed_at, result_balance_cents, reference_transaction_id,
       next_reference_attempt_at, pending_reference_since, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict do nothing returning id`,
    [tx.id, tx.providerId, tx.externalTransactionId, tx.idempotencyKey, tx.payloadHash, tx.walletId, tx.playerId,
      tx.roundId, tx.gameId, tx.kind, toCents(tx.money), tx.money.currency,
      tx.referenceExternalTransactionId ?? null, tx.status, tx.failureCode ?? null, tx.processedAt ?? null,
      placed.balance ? toCents(placed.balance) : null, tx.referenceTransactionId ?? null, placed.retryAt,
      placed.pendingSince, tx.createdAt],
  );
  return inserted.length > 0;
}

/** The retry instant is stored only while the transaction is PENDING_REFERENCE. */
function scheduleOf(tx: WagerTransaction, retryAt: Date | undefined): Date | null {
  return tx.status === WagerTransactionStatus.PendingReference ? retryAt ?? null : null;
}

/** Ledger entry insert, then the wallet update guarded by the version the domain started from. */
async function writeEntry(run: Run, wallet: Wallet | undefined, entry: WalletLedgerEntry | undefined): Promise<void> {
  if (!wallet || !entry) return;
  await run(
    `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency,
       balance_before_cents, balance_after_cents, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [entry.id, entry.walletId, entry.transactionId, entry.direction, toCents(entry.money), entry.money.currency,
      toCents(entry.balanceBefore), toCents(entry.balanceAfter), entry.createdAt],
  );
  // The domain bumped the version once for this entry; the row must still be at the version before it.
  // Under the row lock this cannot fail: a failure is a bug, and it rolls the whole transaction back.
  const updated = await run(
    'update wallets set balance_cents = ?, version = ?, updated_at = ? where id = ? and version = ? returning id',
    [toCents(wallet.balance), wallet.version, wallet.updatedAt, wallet.id, wallet.version - 1],
  );
  if (updated.length !== 1) throw new WageringError(FailureCode.TemporarilyUnavailable, 'Concurrent wallet update');
}

/** Locks and maps the wallet row (every ledger writer takes this lock first). `channel` attributes the wait. */
async function lockWallet(run: Run, walletId: string, channel: Channel): Promise<Wallet | undefined> {
  const started = performance.now();
  try {
    const [w] = (await run('select * from wallets where id = ? for update', [walletId])) as unknown as WalletRow[];
    return w ? rehydrateWallet(w) : undefined;
  } finally {
    // Timed on failure too: a lock timeout is the longest wait of all.
    metrics.walletLockWait.observe({ channel }, (performance.now() - started) / 1000);
  }
}

/**
 * REFUND/ROLLBACK/WIN: resolves the reference by (providerId, referenceExternalTransactionId) and whether it
 * was already reversed by any kind (REFUND or ROLLBACK). Runs under the wallet lock, which serializes
 * reversals of the same wallet; the partial unique index wager_transactions_reversal_once_uq is the
 * database-level guarantee.
 */
async function loadReference(
  run: Run, tx: WagerTransaction,
): Promise<{ reference?: WagerTransaction; alreadyReversed?: boolean }> {
  if (!tx.referenceExternalTransactionId) return {};
  const [r] = (await run(
    'select * from wager_transactions where provider_id = ? and external_transaction_id = ?',
    [tx.providerId, tx.referenceExternalTransactionId],
  )) as unknown as WagerTransactionRow[];
  if (!r) return {};
  const reference = rehydrateTransaction(r);
  const prior = await run(
    `select 1 from wager_transactions where reference_transaction_id = ? and kind in ('REFUND', 'ROLLBACK')
       and status = 'PROCESSED' limit 1`,
    [reference.id],
  );
  return { reference, alreadyReversed: prior.length > 0 };
}

function rehydrateWallet(w: WalletRow): Wallet {
  const currency = String(w.currency).trim();
  return Wallet.rehydrate({
    id: w.id, playerId: w.player_id, currency, balance: fromCents(w.balance_cents, currency),
    version: w.version, createdAt: new Date(w.created_at), updatedAt: new Date(w.updated_at),
  });
}

function rehydrateTransaction(r: WagerTransactionRow): WagerTransaction {
  const currency = String(r.currency).trim();
  return WagerTransaction.rehydrate({
    id: r.id, providerId: r.provider_id, externalTransactionId: r.external_transaction_id,
    idempotencyKey: r.idempotency_key, payloadHash: r.payload_hash, walletId: r.wallet_id, playerId: r.player_id,
    roundId: r.round_id, gameId: r.game_id, kind: r.kind, money: fromCents(r.amount_cents, currency),
    referenceExternalTransactionId: r.reference_external_transaction_id ?? undefined,
    createdAt: new Date(r.created_at), status: r.status,
  });
}
