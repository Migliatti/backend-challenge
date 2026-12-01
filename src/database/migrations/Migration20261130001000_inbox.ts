import { Migration } from '@mikro-orm/migrations';

/**
 * Persistent inbox for the SQS consumer: one row per (consumer_name, message_id),
 * inserted in the same SQL transaction as wallet, ledger and outbox changes, so a
 * redelivered message is detected and never re-applied.
 */
export class Migration20261130001000_inbox extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table inbox_messages (
        consumer_name text not null,
        message_id text not null,
        payload_hash text not null,
        received_at timestamptz not null,
        processed_at timestamptz,
        primary key (consumer_name, message_id)
      );`);
  }

  override async down(): Promise<void> {
    this.addSql('drop table if exists inbox_messages;');
  }
}
