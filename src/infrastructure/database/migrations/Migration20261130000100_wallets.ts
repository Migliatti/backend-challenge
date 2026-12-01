import { Migration } from '@mikro-orm/migrations';

/**
 * Wallets, wager transactions and the append-only ledger. Invariants enforced in
 * the schema: one wallet per player+currency, balance >= 0, version >= 1,
 * at most one ledger entry per (transaction, wallet), entry arithmetic, and
 * ledger immutability (UPDATE/DELETE/TRUNCATE blocked by triggers).
 * Amounts are integer cents (bigint).
 */
export class Migration20261130000100_wallets extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table wallets (
        id uuid primary key,
        player_id uuid not null,
        currency char(3) not null check (currency ~ '^[A-Z]{3}$'),
        balance_cents bigint not null check (balance_cents >= 0),
        version integer not null default 1 check (version >= 1),
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        constraint wallets_player_currency_uq unique (player_id, currency)
      );`);

    this.addSql(`
      create table wager_transactions (
        id uuid primary key,
        provider_id text not null,
        external_transaction_id text not null,
        idempotency_key text not null,
        payload_hash text not null,
        wallet_id uuid not null references wallets(id),
        player_id uuid not null,
        round_id text not null,
        game_id text not null,
        kind text not null check (kind in ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
        amount_cents bigint not null check (amount_cents >= 0),
        currency char(3) not null,
        reference_external_transaction_id text,
        status text not null check (status in ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
        reference_transaction_id uuid references wager_transactions(id),
        failure_code text,
        created_at timestamptz not null default now(),
        processed_at timestamptz,
        constraint wager_transactions_provider_external_uq unique (provider_id, external_transaction_id),
        constraint wager_transactions_id_wallet_uq unique (id, wallet_id),
        constraint wager_transactions_opening_is_internal check (kind <> 'OPENING' or provider_id = 'internal')
      );`);
    this.addSql(
      `create unique index wager_transactions_one_opening_per_wallet on wager_transactions (wallet_id) where kind = 'OPENING';`,
    );

    this.addSql(`
      create table wallet_ledger_entries (
        id uuid primary key,
        wallet_id uuid not null references wallets(id),
        transaction_id uuid not null,
        direction text not null check (direction in ('DEBIT','CREDIT')),
        amount_cents bigint not null check (amount_cents > 0),
        currency char(3) not null,
        balance_before_cents bigint not null check (balance_before_cents >= 0),
        balance_after_cents bigint not null check (balance_after_cents >= 0),
        created_at timestamptz not null default now(),
        constraint wallet_ledger_entries_tx_wallet_uq unique (transaction_id, wallet_id),
        constraint wallet_ledger_entries_tx_fk foreign key (transaction_id, wallet_id)
          references wager_transactions(id, wallet_id),
        constraint wallet_ledger_entries_balanced check (
          balance_after_cents = balance_before_cents
            + case direction when 'CREDIT' then amount_cents else -amount_cents end
        )
      );`);
    this.addSql(`create index wallet_ledger_entries_wallet_idx on wallet_ledger_entries (wallet_id, created_at, id);`);

    this.addSql(`
      create function wallet_ledger_entries_immutable() returns trigger language plpgsql as $$
      begin
        raise exception 'wallet_ledger_entries is immutable (% blocked)', tg_op
          using errcode = 'restrict_violation';
      end $$;`);
    this.addSql(`
      create trigger wallet_ledger_entries_no_update_delete
        before update or delete on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_immutable();`);
    this.addSql(`
      create trigger wallet_ledger_entries_no_truncate
        before truncate on wallet_ledger_entries
        for each statement execute function wallet_ledger_entries_immutable();`);
  }

  override async down(): Promise<void> {
    this.addSql('drop table if exists wallet_ledger_entries;');
    this.addSql('drop function if exists wallet_ledger_entries_immutable();');
    this.addSql('drop table if exists wager_transactions;');
    this.addSql('drop table if exists wallets;');
  }
}
