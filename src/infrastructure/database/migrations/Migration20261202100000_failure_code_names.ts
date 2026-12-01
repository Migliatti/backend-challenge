import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 3 aligns stored failure codes with the spec names (tickets #24, #21, #30).
 * TRANSIENT_FAILURE is never persisted (503 leaves no row), so only
 * wager_transactions.failure_code needs rewriting; the ledger is untouched.
 *
 * Values are bound as parameters (no SQL built from strings). down() reverts each
 * rename except the lossy folds: REFERENCE_NOT_PROCESSED and PLAYER_WALLET_MISMATCH
 * share their target with another code, so they revert to INVALID_REFERENCE_KIND
 * and WALLET_NOT_FOUND (the names they could have had) and cannot be told apart again.
 */
const RENAMES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['INTERNAL_ERROR', 'PERMANENT_PROCESSING_ERROR'],
  ['INVALID_REFERENCE_KIND', 'REFERENCE_KIND_INVALID'],
  ['REFERENCE_NOT_PROCESSED', 'REFERENCE_KIND_INVALID'],
  ['REFERENCE_AMOUNT_MISMATCH', 'AMOUNT_MISMATCH'],
  ['ALREADY_REVERSED', 'REFERENCE_ALREADY_REVERSED'],
  ['REVERSAL_INSUFFICIENT_FUNDS', 'REVERSAL_WOULD_OVERDRAW'],
  ['PLAYER_WALLET_MISMATCH', 'WALLET_NOT_FOUND'],
];

/** Renames whose target is shared with another code, so the reverse mapping is not unique. */
const LOSSY_FOLDS: ReadonlySet<string> = new Set(['REFERENCE_NOT_PROCESSED', 'PLAYER_WALLET_MISMATCH']);

/** Reverse mapping, derived from RENAMES: every rename that can be undone, as [currentCode, previousCode]. */
const REVERTS: ReadonlyArray<readonly [current: string, previous: string]> = RENAMES
  .filter(([from]) => !LOSSY_FOLDS.has(from))
  .map(([previous, current]) => [current, previous] as const);

const RENAME_SQL = 'update wager_transactions set failure_code = ? where failure_code = ?';

export class Migration20261202100000_failure_code_names extends Migration {
  override async up(): Promise<void> {
    for (const [from, to] of RENAMES) await this.execute(RENAME_SQL, [to, from]);
  }

  override async down(): Promise<void> {
    for (const [current, previous] of REVERTS) await this.execute(RENAME_SQL, [previous, current]);
  }
}
