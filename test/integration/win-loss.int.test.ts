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

function body(w: { walletId: string; playerId: string }, kind: string, amount: string, ext = randomUUID()) {
  return {
    providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
    roundId: 'round-1', gameId: 'game-1', kind, money: { amount, currency: 'BRL' },
  };
}

const submit = (b: unknown, key: string) =>
  fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(b),
  });
const walletOf = async (id: string) => (await fetch(`${app.url}/wallets/${id}`)).json();

describe('POST /wagering/transactions (WIN/LOSS)', () => {
  test('WIN credits once, bumps version, and replays idempotently', async () => {
    const w = await newWallet('100.00');
    const b = body(w, 'WIN', '30.00');
    const res = await submit(b, 'win-' + b.externalTransactionId);
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'PROCESSED', balance: { amount: '130.00' }, idempotentReplay: false });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '130.00' }, version: 2 });
    const le = await sql('select direction, amount_cents from wallet_ledger_entries where transaction_id = ?', [out.transactionId]);
    expect(le).toEqual([{ direction: 'CREDIT', amount_cents: '3000' }]);
    const again = await submit(b, 'win-' + b.externalTransactionId);
    expect(await again.json()).toEqual({ ...out, idempotentReplay: true });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '130.00' }, version: 2 });
  });

  test('LOSS is PROCESSED with no balance, version or ledger change; replay works', async () => {
    const w = await newWallet('100.00');
    const b = body(w, 'LOSS', '30.00');
    const res = await submit(b, 'loss-' + b.externalTransactionId);
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: false });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' }, version: 1 });
    const le = await sql('select id from wallet_ledger_entries where transaction_id = ?', [out.transactionId]);
    expect(le).toHaveLength(0);
    const again = await submit(b, 'loss-' + b.externalTransactionId);
    expect(await again.json()).toEqual({ ...out, idempotentReplay: true });
    const conflict = await submit({ ...b, money: { amount: '31.00', currency: 'BRL' } }, 'loss-' + b.externalTransactionId);
    expect(conflict.status).toBe(409);
  });

  test('LOSS accepts 0.00 (moves no balance); WIN/BET/REFUND/ROLLBACK still require a positive amount', async () => {
    const w = await newWallet('100.00');
    const loss = body(w, 'LOSS', '0.00');
    const res = await submit(loss, 'loss0-' + loss.externalTransactionId);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'PROCESSED', balance: { amount: '100.00' } });
    for (const kind of ['BET', 'WIN', 'REFUND', 'ROLLBACK']) {
      const b = { ...body(w, kind, '0.00'), referenceExternalTransactionId: loss.externalTransactionId };
      const r = await submit(b, `zero-${kind}-` + b.externalTransactionId);
      expect(r.status).toBe(400);
    }
  });
});
