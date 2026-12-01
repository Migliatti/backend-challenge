import { Migration } from '@mikro-orm/migrations';

/**
 * Ticket 40: the PENDING_REFERENCE retry schedule takes the spec's names (reference_attempts,
 * next_reference_attempt_at) and gains pending_reference_since, the start of the TTL. The CHECK
 * makes a pending row without its whole schedule impossible; the due index keeps the partial
 * definition and takes the new name.
 */
export class Migration20261203100000_pending_reference_schedule extends Migration {
  override async up(): Promise<void> {
    this.addSql('alter table wager_transactions rename column pending_attempts to reference_attempts;');
    this.addSql('alter table wager_transactions rename column next_attempt_at to next_reference_attempt_at;');
    this.addSql('alter table wager_transactions add column pending_reference_since timestamptz;');
    // Rows already waiting get their schedule from what they hold today; new rows always carry it.
    this.addSql(`
      update wager_transactions
         set pending_reference_since = created_at,
             next_reference_attempt_at = coalesce(next_reference_attempt_at, now())
       where status = 'PENDING_REFERENCE';`);
    this.addSql(`
      alter table wager_transactions
        add constraint wager_transactions_pending_reference_schedule_chk
        check (status <> 'PENDING_REFERENCE' or (
          reference_attempts is not null and next_reference_attempt_at is not null and pending_reference_since is not null));`);
    this.addSql('alter index wager_transactions_pending_due_idx rename to wager_transactions_pending_reference_due_idx;');
  }

  override async down(): Promise<void> {
    this.addSql('alter table wager_transactions drop constraint if exists wager_transactions_pending_reference_schedule_chk;');
    this.addSql('alter index if exists wager_transactions_pending_reference_due_idx rename to wager_transactions_pending_due_idx;');
    this.addSql('alter table wager_transactions drop column if exists pending_reference_since;');
    this.addSql('alter table wager_transactions rename column next_reference_attempt_at to next_attempt_at;');
    this.addSql('alter table wager_transactions rename column reference_attempts to pending_attempts;');
  }
}
