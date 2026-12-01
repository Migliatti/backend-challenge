import { Migration } from '@mikro-orm/migrations';

/**
 * Idempotency-Key is scoped by provider: the same key sent by two providers is two
 * independent submissions, not a replay or a conflict. The unique index moves from
 * (idempotency_key) to (provider_id, idempotency_key), matching the per-provider
 * unique (provider_id, external_transaction_id).
 *
 * down() restores the global index and fails if two providers already share a key;
 * it never deletes audit rows.
 */
export class Migration20261201130000_idempotency_per_provider extends Migration {
  override async up(): Promise<void> {
    this.addSql('drop index if exists wager_transactions_idempotency_key_uq;');
    this.addSql(
      'create unique index wager_transactions_provider_idempotency_key_uq on wager_transactions (provider_id, idempotency_key);',
    );
  }

  override async down(): Promise<void> {
    this.addSql('drop index if exists wager_transactions_provider_idempotency_key_uq;');
    this.addSql('create unique index wager_transactions_idempotency_key_uq on wager_transactions (idempotency_key);');
  }
}
