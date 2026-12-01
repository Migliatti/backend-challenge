import { Injectable } from '@nestjs/common';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { Money } from '../../domain/money/money';
import { Wallet, type OpeningMovement } from '../../domain/wallet/wallet';
import { eventsForTransaction } from '../../domain/events/integration-event';
import { enqueueOutbox } from '../outbox/outbox.publisher';

export class WalletAlreadyExistsError extends Error {
  constructor() {
    super('Wallet already exists for this playerId and currency');
    this.name = 'WalletAlreadyExistsError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Money <-> integer cents as a decimal string (bigint-safe SQL parameter). */
const toCents = (m: Money): string => m.toString().replace('.', '');
const fromCents = (cents: string | number | bigint, currency: string): Money => {
  const c = BigInt(cents);
  return Money.from(`${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`, currency);
};

@Injectable()
export class WalletRepository {
  constructor(private readonly orm: MikroORM) {}

  /** Inserts wallet + optional OPENING transaction + CREDIT entry in one SQL transaction. */
  async insert(wallet: Wallet, opening?: OpeningMovement): Promise<void> {
    try {
      await this.orm.em.fork().transactional(async (em) => {
        const run = (q: string, p: unknown[]) => exec(em, q, p);
        await run(
          `insert into wallets (id, player_id, currency, balance_cents, version, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?)`,
          [wallet.id, wallet.playerId, wallet.currency, toCents(wallet.balance), wallet.version, wallet.createdAt, wallet.updatedAt],
        );
        if (!opening) return;
        const t = opening.transaction;
        await run(
          `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
             wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, status, created_at, processed_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [t.id, t.providerId, t.externalTransactionId, t.idempotencyKey, t.payloadHash, t.walletId, t.playerId,
            t.roundId, t.gameId, t.kind, toCents(t.money), t.money.currency, t.status, t.createdAt, t.processedAt ?? null],
        );
        const e = opening.entry;
        await run(
          `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency,
             balance_before_cents, balance_after_cents, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [e.id, e.walletId, e.transactionId, e.direction, toCents(e.money), e.money.currency,
            toCents(e.balanceBefore), toCents(e.balanceAfter), e.createdAt],
        );
        // Same transaction as the credit, like every other balance-changing write: consumers never miss it.
        await enqueueOutbox(run, eventsForTransaction(t, wallet, e, { correlationId: t.idempotencyKey, at: e.createdAt }));
      });
    } catch (err) {
      // Raw execute() surfaces the pg driver error (code 23505 + constraint name).
      const pg = err as { code?: string; constraint?: string };
      if (pg.code === '23505' && pg.constraint === 'wallets_player_currency_uq') throw new WalletAlreadyExistsError();
      throw err;
    }
  }

  async findById(id: string): Promise<Wallet | undefined> {
    if (!UUID_RE.test(id)) return undefined;
    const [row] = await this.orm.em.getConnection().execute('select * from wallets where id = ?', [id]);
    if (!row) return undefined;
    const currency = String(row.currency).trim();
    return Wallet.rehydrate({
      id: row.id,
      playerId: row.player_id,
      currency,
      balance: fromCents(row.balance_cents, currency),
      version: row.version,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    });
  }
}

function exec(em: EntityManager, q: string, p: unknown[]) {
  return em.getConnection().execute(q, p, 'run', em.getTransactionContext());
}
