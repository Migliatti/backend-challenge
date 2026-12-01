import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../src/database/mikro-orm.config';
import { startApp, testConfig, type RunningApp } from './harness';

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
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);

async function newWallet(amount = '100.00') {
  const playerId = randomUUID();
  const res = await fetch(`${app.url}/wallets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });
  const { id } = await res.json();
  return { walletId: id as string, playerId };
}

function betBody(w: { walletId: string; playerId: string }, amount: string, ext = randomUUID()) {
  return {
    providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
    roundId: 'round-1', gameId: 'game-1', kind: 'BET', money: { amount, currency: 'BRL' },
  };
}

const submit = (body: unknown, key?: string) =>
  fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
    body: JSON.stringify(body),
  });

describe('POST /wagering/transactions (BET)', () => {
  test('debits the wallet, writes PROCESSED tx and one DEBIT entry', async () => {
    const w = await newWallet('100.00');
    const body = betBody(w, '25.00');
    const res = await submit(body, `provider-a:${body.externalTransactionId}`);
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00', currency: 'BRL' }, idempotentReplay: false });
    const wallet = await (await fetch(`${app.url}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '75.00' }, version: 2 });
    const le = await sql('select direction, amount_cents, balance_after_cents from wallet_ledger_entries where transaction_id = ?', [out.transactionId]);
    expect(le).toEqual([{ direction: 'DEBIT', amount_cents: '2500', balance_after_cents: '7500' }]);
  });

  test('identical retry replays the original result without a second debit', async () => {
    const w = await newWallet('100.00');
    const body = betBody(w, '10.00');
    const first = await (await submit(body, 'k-' + body.externalTransactionId)).json();
    const res = await submit({ ...body, money: { currency: 'BRL', amount: '10' } }, 'k-' + body.externalTransactionId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...first, idempotentReplay: true });
    expect((await (await fetch(`${app.url}/wallets/${w.walletId}`)).json()).balance.amount).toBe('90.00');
  });

  test('concurrent identical requests debit exactly once', async () => {
    const w = await newWallet('100.00');
    const body = betBody(w, '10.00');
    const results = await Promise.all(Array.from({ length: 5 }, () => submit(body, 'c-' + body.externalTransactionId)));
    const outs = await Promise.all(results.map((r) => r.json()));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(outs.filter((o) => !o.idempotentReplay)).toHaveLength(1);
    expect((await (await fetch(`${app.url}/wallets/${w.walletId}`)).json()).balance.amount).toBe('90.00');
  });

  test('same key with a different payload is a 409 conflict', async () => {
    const w = await newWallet();
    const body = betBody(w, '10.00');
    const key = 'x-' + body.externalTransactionId;
    expect((await submit(body, key)).status).toBe(200);
    const res = await submit({ ...body, money: { amount: '11.00', currency: 'BRL' } }, key);
    expect(res.status).toBe(409);
    expect((await res.json()).failureCode).toBe('IDEMPOTENCY_CONFLICT');
  });

  test('insufficient funds is REJECTED (422) with failureCode, no ledger, replayable', async () => {
    const w = await newWallet('5.00');
    const body = betBody(w, '10.00');
    const key = 'r-' + body.externalTransactionId;
    const res = await submit(body, key);
    expect(res.status).toBe(422);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '5.00' } });
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [out.transactionId])).toHaveLength(0);
    const again = await submit(body, key);
    expect(again.status).toBe(422);
    expect(await again.json()).toEqual({ ...out, idempotentReplay: true });
  });

  test('OPENING cannot be submitted; missing key and bad payload are 400', async () => {
    const w = await newWallet();
    const opening = await submit({ ...betBody(w, '1.00'), kind: 'OPENING' }, 'o-' + randomUUID());
    expect(opening.status).toBe(400);
    expect((await opening.json()).failureCode).toBe('KIND_NOT_SUBMITTABLE');
    const noKey = await submit(betBody(w, '1.00'));
    expect([noKey.status, (await noKey.json()).failureCode]).toEqual([400, 'MISSING_IDEMPOTENCY_KEY']);
    const bad = await submit({ ...betBody(w, '1.00'), money: { amount: '-1', currency: 'BRL' } }, 'b-' + randomUUID());
    expect([bad.status, (await bad.json()).failureCode]).toEqual([400, 'INVALID_PAYLOAD']);
  });

  test('unknown wallet is 404 WALLET_NOT_FOUND', async () => {
    const res = await submit(betBody({ walletId: randomUUID(), playerId: randomUUID() }, '1.00'), 'n-' + randomUUID());
    expect([res.status, (await res.json()).failureCode]).toEqual([404, 'WALLET_NOT_FOUND']);
  });

  test('idempotency key uniqueness is enforced by the database', async () => {
    const rows = await sql(
      `select 1 from pg_indexes where tablename = 'wager_transactions' and indexname = 'wager_transactions_idempotency_key_uq'`,
    );
    expect(rows).toHaveLength(1);
  });
});
