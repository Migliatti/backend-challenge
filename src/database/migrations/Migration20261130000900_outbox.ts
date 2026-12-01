import { Migration } from '@mikro-orm/migrations';

/**
 * Transactional outbox: rows are inserted in the same SQL transaction as the
 * financial change; publishers claim due rows with FOR UPDATE SKIP LOCKED and
 * a lease (next_attempt_at pushed forward) so a crashed publisher's rows are
 * retaken by another instance once the lease expires.
 */
export class Migration20261130000900_outbox extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table outbox_messages (
        id uuid primary key,
        aggregate_id text not null,
        event_type text not null,
        payload jsonb not null,
        occurred_at timestamptz not null,
        attempts int not null default 0 check (attempts >= 0),
        next_attempt_at timestamptz not null,
        published_at timestamptz
      );`);
    this.addSql(
      `create index outbox_messages_due_idx on outbox_messages (next_attempt_at) where published_at is null;`,
    );
  }

  override async down(): Promise<void> {
    this.addSql('drop table if exists outbox_messages;');
  }
}
