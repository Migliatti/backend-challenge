import { Migration } from '@mikro-orm/migrations';

/**
 * Spec 3 aligns stored failure codes with the spec names (tickets #24, #21, #30).
 * TRANSIENT_FAILURE is never persisted (503 leaves no row), so only
 * wager_transactions.failure_code needs rewriting; the ledger is untouched.
 *
 * down() is lossy for the merged codes: REFERENCE_NOT_PROCESSED folded into
 * REFERENCE_KIND_INVALID and PLAYER_WALLET_MISMATCH folded into WALLET_NOT_FOUND
 * cannot be told apart again, so they revert to INVALID_REFERENCE_KIND / WALLET_NOT_FOUND.
 */
const RENAMES: ReadonlyArray<readonly [string, string]> = [
  ['INTERNAL_ERROR', 'PERMANENT_PROCESSING_ERROR'],
  ['INVALID_REFERENCE_KIND', 'REFERENCE_KIND_INVALID'],
  ['REFERENCE_NOT_PROCESSED', 'REFERENCE_KIND_INVALID'],
  ['REFERENCE_AMOUNT_MISMATCH', 'AMOUNT_MISMATCH'],
  ['ALREADY_REVERSED', 'REFERENCE_ALREADY_REVERSED'],
  ['REVERSAL_INSUFFICIENT_FUNDS', 'REVERSAL_WOULD_OVERDRAW'],
  ['PLAYER_WALLET_MISMATCH', 'WALLET_NOT_FOUND'],
];

const REVERTS: ReadonlyArray<readonly [string, string]> = [
  ['PERMANENT_PROCESSING_ERROR', 'INTERNAL_ERROR'],
  ['REFERENCE_KIND_INVALID', 'INVALID_REFERENCE_KIND'],
  ['AMOUNT_MISMATCH', 'REFERENCE_AMOUNT_MISMATCH'],
  ['REFERENCE_ALREADY_REVERSED', 'ALREADY_REVERSED'],
  ['REVERSAL_WOULD_OVERDRAW', 'REVERSAL_INSUFFICIENT_FUNDS'],
];

export class Migration20261202100000_failure_code_names extends Migration {
  override async up(): Promise<void> {
    for (const [from, to] of RENAMES)
      this.addSql(`update wager_transactions set failure_code = '${to}' where failure_code = '${from}';`);
  }

  override async down(): Promise<void> {
    for (const [from, to] of REVERTS)
      this.addSql(`update wager_transactions set failure_code = '${to}' where failure_code = '${from}';`);
  }
}
