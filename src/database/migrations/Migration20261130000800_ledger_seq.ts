import { Migration } from '@mikro-orm/migrations';

/**
 * Stable ledger pagination. created_at is taken by the application before the
 * wallet lock is acquired, so (created_at, id) can commit out of order and a
 * keyset cursor over it could skip rows. Instead each entry gets a per-wallet
 * sequence assigned at insert time by a trigger. Writers already hold the
 * wallet row lock (SELECT ... FOR UPDATE) while inserting entries, so seq is
 * gap-free and commit-ordered per wallet; the unique index makes any violation
 * fail loudly instead of corrupting order. It also serves the ledger query.
 * Transaction lookups use the existing PK and (provider_id, external_transaction_id) unique.
 */
export class Migration20261130000800_ledger_seq extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table wallet_ledger_entries add column seq bigint;`);
    // Backfill existing rows (immutability triggers must be bypassed just for this).
    this.addSql(`alter table wallet_ledger_entries disable trigger wallet_ledger_entries_no_update_delete;`);
    this.addSql(`
      update wallet_ledger_entries e set seq = s.rn
      from (select id, row_number() over (partition by wallet_id order by created_at, id) rn
            from wallet_ledger_entries) s
      where e.id = s.id;`);
    this.addSql(`alter table wallet_ledger_entries enable trigger wallet_ledger_entries_no_update_delete;`);
    this.addSql(`alter table wallet_ledger_entries alter column seq set not null;`);
    this.addSql(
      `create unique index wallet_ledger_entries_wallet_seq_uq on wallet_ledger_entries (wallet_id, seq);`,
    );
    this.addSql(`
      create function wallet_ledger_entries_assign_seq() returns trigger language plpgsql as $$
      begin
        select coalesce(max(seq), 0) + 1 into new.seq from wallet_ledger_entries where wallet_id = new.wallet_id;
        return new;
      end $$;`);
    this.addSql(`
      create trigger wallet_ledger_entries_seq
        before insert on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_assign_seq();`);
  }

  override async down(): Promise<void> {
    this.addSql('drop trigger if exists wallet_ledger_entries_seq on wallet_ledger_entries;');
    this.addSql('drop function if exists wallet_ledger_entries_assign_seq();');
    this.addSql('drop index if exists wallet_ledger_entries_wallet_seq_uq;');
    this.addSql('alter table wallet_ledger_entries drop column if exists seq;');
  }
}
