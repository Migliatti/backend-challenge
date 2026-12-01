import { Migration } from '@mikro-orm/migrations';

/**
 * A reference can be reversed at most once per reversal kind: at most one
 * PROCESSED REFUND and one PROCESSED ROLLBACK per reference_transaction_id.
 * REJECTED attempts stay auditable and are not constrained.
 */
export class Migration20261130000700_reversal_once extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create unique index wager_transactions_reversal_once_uq
        on wager_transactions (reference_transaction_id, kind)
        where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK');`);
  }

  override async down(): Promise<void> {
    this.addSql('drop index if exists wager_transactions_reversal_once_uq;');
  }
}
