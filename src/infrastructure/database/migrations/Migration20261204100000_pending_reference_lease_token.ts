import { Migration } from '@mikro-orm/migrations';

/**
 * Ticket 43: the lease fence. Every claim of a PENDING_REFERENCE row stamps a fresh token; the claimant
 * acts on the row only while it still holds the latest token, checked again after it takes the wallet
 * lock. A claim whose lease ran out while it waited for that lock finds another token and does nothing.
 * Nullable: rows that were never claimed have no token.
 */
export class Migration20261204100000_pending_reference_lease_token extends Migration {
  override async up(): Promise<void> {
    this.addSql('alter table wager_transactions add column pending_reference_lease_token uuid;');
  }

  override async down(): Promise<void> {
    this.addSql('alter table wager_transactions drop column if exists pending_reference_lease_token;');
  }
}
