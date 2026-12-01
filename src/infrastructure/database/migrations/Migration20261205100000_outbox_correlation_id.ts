import { Migration } from '@mikro-orm/migrations';

/**
 * Log context across the outbox: the correlation id of the unit of work that wrote an event (the
 * X-Correlation-Id of an HTTP request, the correlation of a queue message or reference attempt) is
 * stored with its outbox row, so the publisher logs the same id the api logged. Nullable: rows
 * written before this migration have none.
 */
export class Migration20261205100000_outbox_correlation_id extends Migration {
  override async up(): Promise<void> {
    this.addSql('alter table outbox_messages add column correlation_id varchar(128);');
  }

  override async down(): Promise<void> {
    this.addSql('alter table outbox_messages drop column if exists correlation_id;');
  }
}
