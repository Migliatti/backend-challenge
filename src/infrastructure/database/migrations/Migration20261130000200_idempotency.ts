import { Migration } from '@mikro-orm/migrations';

/**
 * Persistent idempotency: the Idempotency-Key is unique in the database (not in
 * memory), and the balance reported to the client is stored so replays return
 * the original result even after later movements.
 */
export class Migration20261130000200_idempotency extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create unique index wager_transactions_idempotency_key_uq on wager_transactions (idempotency_key);`,
    );
    this.addSql(
      `alter table wager_transactions add column result_balance_cents bigint check (result_balance_cents >= 0);`,
    );
  }

  override async down(): Promise<void> {
    this.addSql('alter table wager_transactions drop column if exists result_balance_cents;');
    this.addSql('drop index if exists wager_transactions_idempotency_key_uq;');
  }
}
