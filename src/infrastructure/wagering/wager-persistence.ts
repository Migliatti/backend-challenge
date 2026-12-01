import type { EntityManager } from '@mikro-orm/postgresql';
import type { WagerTransactionKind, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import type { FailureCode } from '../../domain/wagering/failure-code';

/**
 * Low-level SQL primitives and row shapes shared by the wagering writers. The ledger write protocol itself
 * (wallet lock, reference loading, versioned update, outbox) is owned by LedgerWrite in ledger-write.ts.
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
