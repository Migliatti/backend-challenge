import { Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';

type Row = Record<string, any>;

/** Read-only queries over the ledger and wager transactions (raw SQL, no locks). */
@Injectable()
export class QueriesRepository {
  constructor(private readonly orm: MikroORM) {}

  private run(q: string, p: unknown[]): Promise<Row[]> {
    return this.orm.em.getConnection().execute(q, p);
  }

  async walletExists(walletId: string): Promise<boolean> {
    return (await this.run('select 1 from wallets where id = ?', [walletId])).length > 0;
  }

  /** Keyset page over (wallet_id, seq); fetches limit+1 to know whether more exist. */
  ledgerPage(walletId: string, afterSeq: bigint, limit: number): Promise<Row[]> {
    return this.run(
      `select * from wallet_ledger_entries where wallet_id = ? and seq > ? order by seq limit ?`,
      [walletId, afterSeq.toString(), limit + 1],
    );
  }

  async transactionById(id: string): Promise<Row | undefined> {
    return (await this.run('select * from wager_transactions where id = ?', [id]))[0];
  }

  async transactionByExternal(providerId: string, externalId: string): Promise<Row | undefined> {
    return (await this.run(
      'select * from wager_transactions where provider_id = ? and external_transaction_id = ?',
      [providerId, externalId],
    ))[0];
  }
}
