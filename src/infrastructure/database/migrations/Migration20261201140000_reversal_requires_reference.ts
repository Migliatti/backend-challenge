import { Migration } from '@mikro-orm/migrations';

/**
 * A REFUND or ROLLBACK always names the transaction it reverses. The API rejects a
 * missing reference with 400 before it reaches the database; this CHECK is the backstop,
 * so no code path can persist a reversal that points at nothing.
 */
export class Migration20261201140000_reversal_requires_reference extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      alter table wager_transactions add constraint wager_transactions_reversal_has_reference
        check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null);`);
  }

  override async down(): Promise<void> {
    this.addSql('alter table wager_transactions drop constraint if exists wager_transactions_reversal_has_reference;');
  }
}
