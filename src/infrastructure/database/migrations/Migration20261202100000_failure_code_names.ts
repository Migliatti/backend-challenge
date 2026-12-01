import { Migration } from '@mikro-orm/migrations';

/**
 * Ticket #24 aligns the stored failure codes with the spec names: INTERNAL_ERROR becomes
 * PERMANENT_PROCESSING_ERROR (FAILED rows, HTTP 500). TRANSIENT_FAILURE is never persisted
 * (it is a 503 that leaves no row), so only wager_transactions.failure_code needs rewriting.
 * Updates touch only failure_code; the ledger and the audit trail are unchanged.
 *
 * down() restores the previous name for the same rows.
 */
export class Migration20261202100000_failure_code_names extends Migration {
  override async up(): Promise<void> {
    this.addSql(`update wager_transactions set failure_code = 'PERMANENT_PROCESSING_ERROR' where failure_code = 'INTERNAL_ERROR';`);
  }

  override async down(): Promise<void> {
    this.addSql(`update wager_transactions set failure_code = 'INTERNAL_ERROR' where failure_code = 'PERMANENT_PROCESSING_ERROR';`);
  }
}
