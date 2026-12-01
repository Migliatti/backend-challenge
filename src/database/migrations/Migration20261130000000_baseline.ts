import { Migration } from '@mikro-orm/migrations';

/** Baseline: enables pgcrypto (gen_random_uuid) used by later tables. */
export class Migration20261130000000_baseline extends Migration {
  override async up(): Promise<void> {
    this.addSql('create extension if not exists "pgcrypto";');
  }

  override async down(): Promise<void> {
    this.addSql('drop extension if exists "pgcrypto";');
  }
}
