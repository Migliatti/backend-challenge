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

async function bet(w: { walletId: string; playerId: string }, amount: string, ext = randomUUID()) {
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': `k-${ext}` },
    body: JSON.stringify({
      providerId: 'provider-q', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
      roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' },
    }),
  });
  return { ext, body: await res.json() };
}

const get = async (path: string) => {
  const res = await fetch(`${app.url}${path}`);
  return { status: res.status, body: await res.json() };
};

describe('GET /wallets/:walletId/ledger', () => {
  test('pages entries in order with an opaque cursor, stable under new inserts', async () => {
    const w = await newWallet('100.00');
    await bet(w, '1.00');
    await bet(w, '2.00');
    const p1 = await get(`/wallets/${w.walletId}/ledger?limit=2`);
    expect(p1.status).toBe(200);
    expect(p1.body.items.map((e: any) => e.amount.amount)).toEqual(['100.00', '1.00']);
    expect(p1.body.items[1]).toMatchObject({ direction: 'DEBIT', balanceAfter: { amount: '99.00', currency: 'BRL' } });
    expect(typeof p1.body.nextCursor).toBe('string');
    await bet(w, '3.00'); // inserted between page fetches
    const p2 = await get(`/wallets/${w.walletId}/ledger?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((e: any) => e.amount.amount)).toEqual(['2.00', '3.00']);
    const p3 = await get(`/wallets/${w.walletId}/ledger?limit=2&cursor=${p2.body.nextCursor}`);
    expect(p3.body).toEqual({ items: [], nextCursor: null });
  });

  test('limit is capped and validated; bad cursor is 400; unknown wallet is 404', async () => {
    const w = await newWallet('1.00');
    expect((await get(`/wallets/${w.walletId}/ledger?limit=100000`)).status).toBe(200);
    expect((await get(`/wallets/${w.walletId}/ledger?limit=0`)).status).toBe(400);
    expect((await get(`/wallets/${w.walletId}/ledger?cursor=garbage`)).body.failureCode).toBe('VALIDATION_ERROR');
    const nf = await get(`/wallets/${randomUUID()}/ledger`);
    expect(nf).toEqual({ status: 404, body: expect.objectContaining({ failureCode: 'WALLET_NOT_FOUND' }) });
  });
});

describe('transaction lookups', () => {
  test('by id and by provider/external id; 404 TRANSACTION_NOT_FOUND otherwise', async () => {
    const w = await newWallet('10.00');
    const { ext, body } = await bet(w, '4.00');
    const byId = await get(`/wagering/transactions/${body.transactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({
      transactionId: body.transactionId, providerId: 'provider-q', externalTransactionId: ext, kind: 'BET',
      status: 'PROCESSED', money: { amount: '4.00', currency: 'BRL' }, walletId: w.walletId,
    });
    const byExt = await get(`/providers/provider-q/wagering/transactions/${ext}`);
    expect(byExt.body).toEqual(byId.body);
    for (const p of [`/wagering/transactions/${randomUUID()}`, `/wagering/transactions/not-a-uuid`,
      `/providers/provider-q/wagering/transactions/${randomUUID()}`]) {
      const r = await get(p);
      expect(r.status).toBe(404);
      expect(r.body.failureCode).toBe('TRANSACTION_NOT_FOUND');
    }
  });
});
