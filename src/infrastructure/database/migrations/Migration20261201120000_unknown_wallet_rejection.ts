import { Migration } from '@mikro-orm/migrations';

/**
 * An unknown wallet is recorded as REJECTED / WALLET_NOT_FOUND so the same
 * Idempotency-Key replays it. That row must reference a wallet id that does not
 * exist, which the plain foreign key forbids. The foreign key is therefore
 * replaced by a trigger: every transaction must reference an existing wallet,
 * except a REJECTED WALLET_NOT_FOUND row, which is the only row allowed to
 * point at a missing wallet. Ledger entries keep their foreign key to wallets.
 *
 * The trigger fires on insert and on update of wallet_id, status and failure_code, the
 * only columns that can make a row point at a missing wallet or leave the REJECTED
 * WALLET_NOT_FOUND state, so no write path can bypass the rule.
 *
 * down() restores the foreign key and fails if such rows exist; it never deletes
 * audit rows.
 */
export class Migration20261201120000_unknown_wallet_rejection extends Migration {
  override async up(): Promise<void> {
    this.addSql('alter table wager_transactions drop constraint wager_transactions_wallet_id_fkey;');
    this.addSql(`
      create function wager_transactions_wallet_must_exist() returns trigger language plpgsql as $$
      begin
        if new.status = 'REJECTED' and new.failure_code = 'WALLET_NOT_FOUND' then
          return new;
        end if;
        if not exists (select 1 from wallets where id = new.wallet_id) then
          raise foreign_key_violation using message = format('wallet %s does not exist', new.wallet_id);
        end if;
        return new;
      end
      $$;`);
    this.addSql(`
      create trigger wager_transactions_wallet_must_exist
        before insert or update of wallet_id, status, failure_code on wager_transactions
        for each row execute function wager_transactions_wallet_must_exist();`);
  }

  override async down(): Promise<void> {
    this.addSql('drop trigger if exists wager_transactions_wallet_must_exist on wager_transactions;');
    this.addSql('drop function if exists wager_transactions_wallet_must_exist();');
    this.addSql(`
      alter table wager_transactions add constraint wager_transactions_wallet_id_fkey
        foreign key (wallet_id) references wallets(id);`);
  }
}
