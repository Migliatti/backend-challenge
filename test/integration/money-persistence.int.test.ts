import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { fromCents, toCents } from '../../src/infrastructure/database/money-mapper';
import { Money } from '../../src/domain/money/money';
import { testConfig } from '../harness';

// Scratch table with the same column declaration as wallets.balance_cents (bigint).
// Real wallets are not used: assertLedgerInvariant rejects any wallet whose balance
// has no matching ledger, and a round-trip check needs no ledger.
const table = `money_roundtrip_${randomUUID().replace(/-/g, '')}`;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.em.getConnection().execute(
    `create table "${table}" (id int primary key, balance_cents bigint not null check (balance_cents >= 0))`,
  );
});
afterAll(async () => {
  await orm?.em.getConnection().execute(`drop table if exists "${table}"`);
  await orm?.close(true);
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);

/** Reads balance_cents back exactly as the driver returns it (bigint -> string). */
async function readCents(id: number): Promise<string> {
  const [row] = (await sql(`select balance_cents from "${table}" where id = ?`, [id])) as { balance_cents: string }[];
  return row!.balance_cents;
}

describe('money <-> bigint cents persistence', () => {
  test('the column is a real bigint', async () => {
    const [col] = await sql(
      `select data_type from information_schema.columns where table_name = ? and column_name = 'balance_cents'`,
      [table],
    );
    expect(col).toEqual({ data_type: 'bigint' });
  });

  test.each([
    ['0.01', 1],
    ['25.00', 2],
    ['25', 3],
    ['0.00', 4],
    // Largest amount a signed 64-bit cents column can hold: 2^63 - 1 cents.
    ['92233720368547758.07', 5],
  ])('round-trips %p through the bigint column exactly', async (amount, id) => {
    const money = Money.from(amount, 'BRL');
    await sql(`insert into "${table}" (id, balance_cents) values (?, ?)`, [id, toCents(money)]);
    const back = fromCents(await readCents(id), 'BRL');
    expect(back.equals(money)).toBe(true);
    expect(back.toString()).toBe(money.toString());
    expect(back.toJSON()).toEqual({ amount: money.toString(), currency: 'BRL' });
  });

  test('a value stored as cents reads back as the same Money', async () => {
    await sql(`insert into "${table}" (id, balance_cents) values (?, ?)`, [100, '123456789012345678']);
    expect(fromCents(await readCents(100), 'USD').toString()).toBe('1234567890123456.78');
  });
});
