import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(testConfig());
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);

async function createWallet(body: unknown) {
  return fetch(`${app.url}/wallets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /wallets and GET /wallets/:id', () => {
  test('creates a wallet with version 1 and returns it on GET', async () => {
    const playerId = randomUUID();
    const res = await createWallet({ playerId, initialBalance: { amount: '1000.00', currency: 'BRL' } });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created).toMatchObject({ playerId, balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });

    const got = await fetch(`${app.url}/wallets/${created.id}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(created);
  });

  test('positive initial balance writes one OPENING transaction and one CREDIT ledger entry', async () => {
    const res = await createWallet({ playerId: randomUUID(), initialBalance: { amount: '12.34', currency: 'BRL' } });
    const { id } = await res.json();
    const tx = await sql('select kind, status, amount_cents from wager_transactions where wallet_id = ?', [id]);
    expect(tx).toEqual([{ kind: 'OPENING', status: 'PROCESSED', amount_cents: '1234' }]);
    const le = await sql(
      'select direction, amount_cents, balance_before_cents, balance_after_cents from wallet_ledger_entries where wallet_id = ?',
      [id],
    );
    expect(le).toEqual([{ direction: 'CREDIT', amount_cents: '1234', balance_before_cents: '0', balance_after_cents: '1234' }]);
  });

  test('positive initial balance enqueues the OPENING integration events in the same transaction', async () => {
    const res = await createWallet({ playerId: randomUUID(), initialBalance: { amount: '12.34', currency: 'BRL' } });
    const { id } = await res.json();
    const events = await sql(
      `select event_type from outbox_messages where payload::text like ? order by event_type`, [`%${id}%`],
    );
    expect(events.map((e: any) => e.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('zero initial balance writes no transaction nor ledger', async () => {
    const res = await createWallet({ playerId: randomUUID(), initialBalance: { amount: '0.00', currency: 'BRL' } });
    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect(await sql('select 1 from wager_transactions where wallet_id = ?', [id])).toHaveLength(0);
    expect(await sql('select 1 from wallet_ledger_entries where wallet_id = ?', [id])).toHaveLength(0);
  });

  test('duplicate playerId + currency is 409, other currency is fine', async () => {
    const playerId = randomUUID();
    expect((await createWallet({ playerId, initialBalance: { amount: '1.00', currency: 'BRL' } })).status).toBe(201);
    expect((await createWallet({ playerId, initialBalance: { amount: '1.00', currency: 'BRL' } })).status).toBe(409);
    expect((await createWallet({ playerId, initialBalance: { amount: '1.00', currency: 'USD' } })).status).toBe(201);
  });

  test('invalid payload is 400', async () => {
    expect((await createWallet({ playerId: randomUUID(), initialBalance: { amount: '-1', currency: 'BRL' } })).status).toBe(400);
    expect((await createWallet({ initialBalance: { amount: '1.00', currency: 'BRL' } })).status).toBe(400);
    expect((await createWallet({ playerId: randomUUID() })).status).toBe(400);
  });

  test('unknown wallet is 404', async () => {
    expect((await fetch(`${app.url}/wallets/${randomUUID()}`)).status).toBe(404);
    expect((await fetch(`${app.url}/wallets/not-a-uuid`)).status).toBe(404);
  });
});

describe('schema constraints', () => {
  async function seed() {
    const res = await createWallet({ playerId: randomUUID(), initialBalance: { amount: '5.00', currency: 'BRL' } });
    const { id } = await res.json();
    const [entry] = await sql('select id, transaction_id from wallet_ledger_entries where wallet_id = ?', [id]);
    return { walletId: id as string, entryId: entry!.id as string, txId: entry!.transaction_id as string };
  }

  test('unique wallet per player + currency', async () => {
    const p = randomUUID();
    await sql(`insert into wallets (id, player_id, currency, balance_cents) values (?, ?, 'BRL', 0)`, [randomUUID(), p]);
    await expect(sql(`insert into wallets (id, player_id, currency, balance_cents) values (?, ?, 'BRL', 0)`, [randomUUID(), p])).rejects.toThrow();
  });

  test('balance cannot go negative', async () => {
    const { walletId } = await seed();
    await expect(sql('update wallets set balance_cents = -1 where id = ?', [walletId])).rejects.toThrow();
  });

  test('ledger rejects UPDATE and DELETE', async () => {
    const { entryId } = await seed();
    await expect(sql('update wallet_ledger_entries set amount_cents = 1 where id = ?', [entryId])).rejects.toThrow(/immutable/);
    await expect(sql('delete from wallet_ledger_entries where id = ?', [entryId])).rejects.toThrow(/immutable/);
  });

  test('at most one ledger entry per transaction per wallet', async () => {
    const { walletId, txId } = await seed();
    await expect(
      sql(
        `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency, balance_before_cents, balance_after_cents)
         values (?, ?, ?, 'CREDIT', 100, 'BRL', 500, 600)`,
        [randomUUID(), walletId, txId],
      ),
    ).rejects.toThrow();
  });

  test('ledger arithmetic is enforced by the schema', async () => {
    const { walletId } = await seed();
    const txId = randomUUID();
    await sql(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, round_id, game_id, kind, amount_cents, currency, status)
       select ?, 'p', ?, ?, 'h', id, player_id, 'r', 'g', 'BET', 100, 'BRL', 'PENDING' from wallets where id = ?`,
      [txId, txId, txId, walletId],
    );
    const insertEntry = (after: number) =>
      sql(
        `insert into wallet_ledger_entries (id, wallet_id, transaction_id, direction, amount_cents, currency, balance_before_cents, balance_after_cents)
         values (?, ?, ?, 'DEBIT', 100, 'BRL', 500, ?)`,
        [randomUUID(), walletId, txId, after],
      );
    await expect(insertEntry(500)).rejects.toThrow(/wallet_ledger_entries_balanced/);
    await insertEntry(400);
    // keep the global balance == ledger invariant (ticket 13) for this hand-built fixture
    await sql('update wallets set balance_cents = 400 where id = ?', [walletId]);
  });
});
