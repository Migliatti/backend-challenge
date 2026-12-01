import type { EntityManager } from '@mikro-orm/postgresql';
import { Wallet } from '../../domain/wallet/wallet';
import {
  WagerTransaction, WagerTransactionStatus, type WagerTransactionKind,
} from '../../domain/wallet/wager-transaction';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry';
import { FailureCode, WageringError, discloseBalanceFor } from '../../domain/wagering/failure-code';
import { metrics, type Channel } from '../observability/metrics';
import { fromCents, toCents } from '../database/money-mapper';

/**
 * Persistence helpers shared by every ledger writer (WageringRepository and
 * PendingReferenceRepository): row mappers, reference lookup and the single
 * "persist outcome" write (transaction status + ledger entry + versioned wallet update).
 */
export type Run = (q: string, p: unknown[]) => Promise<Record<string, unknown>[]>;

export interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance_cents: string | number;
  version: number;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface WagerTransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  payload_hash: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: WagerTransactionKind;
  amount_cents: string | number;
  currency: string;
  reference_external_transaction_id: string | null;
  status: WagerTransactionStatus;
  failure_code: FailureCode | null;
  result_balance_cents: string | number | null;
  reference_attempts: number;
  next_reference_attempt_at: string | Date | null;
  pending_reference_since: string | Date | null;
  pending_reference_lease_token: string | null;
  created_at: string | Date;
}

export function exec(em: EntityManager, q: string, p: unknown[]): Promise<Record<string, unknown>[]> {
  return em.getConnection().execute(q, p, 'all', em.getTransactionContext());
}

/**
 * Bounds how long this transaction waits for a row or index lock. An expired wait raises
 * lock_not_available (55P03), which infra-error.ts classifies as transient (503), instead of hanging.
 * SET LOCAL applies to the current transaction only. `ms` is interpolated into SQL, so it must be a
 * positive safe integer: PostgreSQL reads 0 as "no timeout", and anything else would produce invalid SQL.
 */
export async function setLockTimeout(run: Run, ms: number): Promise<void> {
  if (!Number.isSafeInteger(ms) || ms <= 0)
    throw new RangeError(`lock timeout must be a positive integer number of milliseconds (got ${String(ms)})`);
  await run(`set local lock_timeout = '${ms}ms'`, []);
}

export function rehydrateWallet(w: WalletRow): Wallet {
  const currency = String(w.currency).trim();
  return Wallet.rehydrate({
    id: w.id, playerId: w.player_id, currency, balance: fromCents(w.balance_cents, currency),
    version: w.version, createdAt: new Date(w.created_at), updatedAt: new Date(w.updated_at),
  });
}

export function rehydrateTransaction(r: WagerTransactionRow): WagerTransaction {
  const currency = String(r.currency).trim();
  return WagerTransaction.rehydrate({
    id: r.id, providerId: r.provider_id, externalTransactionId: r.external_transaction_id,
    idempotencyKey: r.idempotency_key, payloadHash: r.payload_hash, walletId: r.wallet_id, playerId: r.player_id,
    roundId: r.round_id, gameId: r.game_id, kind: r.kind, money: fromCents(r.amount_cents, currency),
    referenceExternalTransactionId: r.reference_external_transaction_id ?? undefined,
    createdAt: new Date(r.created_at), status: r.status,
  });
}

/** Locks and maps the wallet row (every ledger writer takes this lock first). `channel` attributes the wait. */
export async function lockWallet(run: Run, walletId: string, channel: Channel): Promise<Wallet | undefined> {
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
 * REFUND/ROLLBACK: resolves the reference by (providerId, referenceExternalTransactionId)
 * and whether it was already reversed by any kind (REFUND or ROLLBACK). Runs under the wallet lock,
 * which serializes reversals of the same wallet; the partial unique index
 * wager_transactions_reversal_once_uq is the database-level guarantee.
 */
export async function loadReference(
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

/**
 * Writes the outcome of applying `tx` to `wallet` (already mutated in memory):
 * transaction status/result, the ledger entry if any, and the wallet with optimistic
 * version check on top of the row lock. `retryAt` is the first retry instant of a transaction
 * left PENDING_REFERENCE; the row CHECK requires it in that state and forbids it otherwise.
 */
export async function persistOutcome(
  run: Run, tx: WagerTransaction, wallet: Wallet | undefined, entry: WalletLedgerEntry | undefined, now: Date,
  retryAt: Date | undefined,
) {
  const balance = wallet && discloseBalanceFor(tx.failureCode) ? toCents(wallet.balance) : null;
  const pending = tx.status === WagerTransactionStatus.PendingReference;
  await run(
    `update wager_transactions set status = ?, failure_code = ?, processed_at = ?, result_balance_cents = ?,
       reference_transaction_id = ?, next_reference_attempt_at = ?,
       pending_reference_since = coalesce(?, pending_reference_since) where id = ?`,
    [tx.status, tx.failureCode ?? null, tx.processedAt ?? null, balance,
      tx.referenceTransactionId ?? null, retryAt ?? null, pending ? now : null, tx.id],
  );
  if (!wallet || !entry) return;
  await run(
    `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency,
       balance_before_cents, balance_after_cents, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [entry.id, entry.walletId, entry.transactionId, entry.direction, toCents(entry.money), entry.money.currency,
      toCents(entry.balanceBefore), toCents(entry.balanceAfter), entry.createdAt],
  );
  const updated = await run(
    'update wallets set balance_cents = ?, version = ?, updated_at = ? where id = ? and version = ? returning id',
    [toCents(wallet.balance), wallet.version, wallet.updatedAt, wallet.id, wallet.version - 1],
  );
  if (updated.length !== 1) throw new WageringError(FailureCode.TemporarilyUnavailable, 'Concurrent wallet update');
}
