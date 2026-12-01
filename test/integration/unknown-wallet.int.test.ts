import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { testConfig } from '../harness';

// Guards the wager_transactions_wallet_must_exist trigger (migration Migration20261201120000_unknown_wallet_rejection):
// every write that can point a transaction at a missing wallet must be refused, except a REJECTED WALLET_NOT_FOUND row.

let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
});
afterAll(async () => {
  await orm?.close(true);
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
const missingWallet = () => randomUUID();

/** A wallet at zero balance with an empty ledger, so the shared balance == ledger invariant still holds. */
async function liveWallet(): Promise<string> {
  const id = randomUUID();
  await sql('insert into wallets (id, player_id, currency, balance_cents, version) values (?, ?, ?, ?, ?)',
    [id, randomUUID(), 'BRL', 0, 1]);
  return id;
}

async function insertTx(walletId: string, status: string, failureCode: string | null = null): Promise<string> {
  const id = randomUUID();
  await sql(
    `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
       player_id, round_id, game_id, kind, amount_cents, currency, status, failure_code, created_at)
     values (?, 'provider-a', ?, ?, 'h', ?, ?, 'round-1', 'game-1', 'BET', 4000, 'BRL', ?, ?, now())`,
    [id, randomUUID(), randomUUID(), walletId, randomUUID(), status, failureCode],
  );
  return id;
}

/** A REJECTED WALLET_NOT_FOUND row that points at a wallet id which does not exist. */
async function unknownWalletRow(): Promise<string> {
  return insertTx(missingWallet(), 'REJECTED', 'WALLET_NOT_FOUND');
}

const MISSING = /does not exist/;

describe('unknown-wallet trigger on wager_transactions', () => {
  test('a transaction that points at a missing wallet cannot be inserted', async () => {
    await expect(insertTx(missingWallet(), 'PENDING')).rejects.toThrow(MISSING);
  });

  test('REJECTED WALLET_NOT_FOUND may be inserted against a missing wallet', async () => {
    await expect(unknownWalletRow()).resolves.toBeString();
  });

  test('UPDATE of wallet_id to a missing wallet is refused', async () => {
    const id = await insertTx(await liveWallet(), 'PENDING');
    await expect(sql('update wager_transactions set wallet_id = ? where id = ?', [missingWallet(), id]))
      .rejects.toThrow(MISSING);
  });

  test('UPDATE of status away from REJECTED WALLET_NOT_FOUND on a missing wallet is refused', async () => {
    const id = await unknownWalletRow();
    await expect(sql(`update wager_transactions set status = 'FAILED', failure_code = 'PERMANENT_PROCESSING_ERROR'
      where id = ?`, [id])).rejects.toThrow(MISSING);
  });

  test('UPDATE of failure_code alone on a missing wallet is refused', async () => {
    const id = await unknownWalletRow();
    await expect(sql(`update wager_transactions set failure_code = 'REFERENCE_MISMATCH' where id = ?`, [id]))
      .rejects.toThrow(MISSING);
  });

  test('UPDATE that keeps REJECTED WALLET_NOT_FOUND on a missing wallet is allowed', async () => {
    const id = await unknownWalletRow();
    await sql(`update wager_transactions set status = 'REJECTED', failure_code = 'WALLET_NOT_FOUND' where id = ?`, [id]);
    const [row] = await sql('select status, failure_code from wager_transactions where id = ?', [id]);
    expect(row).toEqual({ status: 'REJECTED', failure_code: 'WALLET_NOT_FOUND' });
  });

  test('UPDATE of a transaction with a live wallet is unaffected', async () => {
    const id = await insertTx(await liveWallet(), 'PENDING');
    await sql(`update wager_transactions set status = 'PROCESSED' where id = ?`, [id]);
    const [row] = await sql('select status from wager_transactions where id = ?', [id]);
    expect(row).toEqual({ status: 'PROCESSED' });
  });
});

describe('unknown-wallet trigger scope', () => {
  test('the trigger fires on insert or on update of wallet_id, status or failure_code only', async () => {
    const [row] = await sql(`select pg_get_triggerdef(oid) as def from pg_trigger
      where tgname = 'wager_transactions_wallet_must_exist'`);
    expect(String(row!.def)).toContain('BEFORE INSERT OR UPDATE OF wallet_id, status, failure_code ON');
  });
});
