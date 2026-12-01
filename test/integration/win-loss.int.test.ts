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

describe('POST /wagering/transactions (WIN with reference)', () => {
  async function placeBet(w: { walletId: string; playerId: string }, roundId = 'round-1') {
    const b = { ...body(w, 'BET', '40.00'), roundId };
    const res = await submit(b, 'bet-' + b.externalTransactionId);
    return { ...b, json: await res.json() };
  }
  const winReferencing = (w: { walletId: string; playerId: string }, ref: { externalTransactionId: string }, roundId = 'round-1') => ({
    ...body(w, 'WIN', '60.00'), roundId, referenceExternalTransactionId: ref.externalTransactionId,
  });

  test('WIN referencing a PROCESSED BET of the same Round credits once and links the BET', async () => {
    const w = await newWallet('100.00');
    const bet = await placeBet(w);
    const win = winReferencing(w, bet);
    const res = await submit(win, 'win-ref-' + win.externalTransactionId);
    expect(res.status).toBe(200);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'PROCESSED', balance: { amount: '120.00' } });
    const [row] = await sql('select reference_transaction_id from wager_transactions where id = ?', [out.transactionId]);
    expect(row!.reference_transaction_id).toBe(bet.json.transactionId);
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '120.00' } });
  });

  test('WIN whose reference has not arrived is PENDING_REFERENCE (202) and moves no balance', async () => {
    const w = await newWallet('100.00');
    const win = winReferencing(w, { externalTransactionId: randomUUID() });
    const res = await submit(win, 'win-pend-' + win.externalTransactionId);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: 'PENDING_REFERENCE' });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '100.00' } });
  });

  test('WIN referencing a WIN is REFERENCE_KIND_INVALID (422) with no balance change', async () => {
    const w = await newWallet('100.00');
    const win1 = body(w, 'WIN', '10.00');
    expect((await submit(win1, 'win1-' + win1.externalTransactionId)).status).toBe(200);
    const win2 = winReferencing(w, win1);
    const res = await submit(win2, 'win2-' + win2.externalTransactionId);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '110.00' } });
  });

  test('WIN referencing a BET of another Round is REFERENCE_MISMATCH (422)', async () => {
    const w = await newWallet('100.00');
    const bet = await placeBet(w, 'round-1');
    const win = winReferencing(w, bet, 'round-2');
    const res = await submit(win, 'win-round-' + win.externalTransactionId);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_MISMATCH' });
    expect(await walletOf(w.walletId)).toMatchObject({ balance: { amount: '60.00' } });
  });
});
