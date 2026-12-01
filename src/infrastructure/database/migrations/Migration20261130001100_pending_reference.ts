import { Migration } from '@mikro-orm/migrations';

/**
 * PENDING_REFERENCE reprocessing schedule: attempts made so far and when the
 * next one is due. The partial index keeps the worker's due scan cheap.
 */
export class Migration20261130001100_pending_reference extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      alter table wager_transactions
        add column pending_attempts int not null default 0 check (pending_attempts >= 0),
        add column next_attempt_at timestamptz;`);
    this.addSql(`
      create index wager_transactions_pending_due_idx
        on wager_transactions (next_attempt_at) where status = 'PENDING_REFERENCE';`);
    this.addSql(`
      create index wager_transactions_pending_ref_idx
        on wager_transactions (provider_id, reference_external_transaction_id) where status = 'PENDING_REFERENCE';`);
  }

  override async down(): Promise<void> {
    this.addSql('drop index if exists wager_transactions_pending_ref_idx;');
    this.addSql('drop index if exists wager_transactions_pending_due_idx;');
    this.addSql('alter table wager_transactions drop column if exists next_attempt_at, drop column if exists pending_attempts;');
  }
}
