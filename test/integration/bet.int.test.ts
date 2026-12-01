import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createTestWallet, startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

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

const newWallet = (amount = '100.00') => createTestWallet(app, { amount });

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

  test('idempotency keys are scoped by provider: the same key under another provider does not collide', async () => {
    const w = await newWallet('100.00');
    const key = 'scope-' + randomUUID();
    const a = betBody(w, '10.00');
    const first = await submit(a, key);
    expect(first.status).toBe(200);
    const outA = await first.json();
    // Same key and same externalTransactionId, but another provider: both are unique per provider.
    const b = { ...betBody(w, '10.00', a.externalTransactionId), providerId: 'provider-b' };
    const second = await submit(b, key);
    expect(second.status).toBe(200);
    const outB = await second.json();
    expect(outB).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
    expect(outB.transactionId).not.toBe(outA.transactionId);
    expect(outB.balance.amount).toBe('80.00');
    expect((await (await fetch(`${app.url}/wallets/${w.walletId}`)).json()).balance.amount).toBe('80.00');
    // The same key under provider-a still replays provider-a's original result.
    const replay = await submit(a, key);
    expect(await replay.json()).toEqual({ ...outA, idempotentReplay: true });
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

  test('OPENING cannot be submitted; missing or empty key and bad payload are 400 VALIDATION_ERROR', async () => {
    const w = await newWallet();
    const opening = await submit({ ...betBody(w, '1.00'), kind: 'OPENING' }, 'o-' + randomUUID());
    expect([opening.status, (await opening.json()).failureCode]).toEqual([400, 'VALIDATION_ERROR']);
    const noKey = await submit(betBody(w, '1.00'));
    expect([noKey.status, (await noKey.json()).failureCode]).toEqual([400, 'VALIDATION_ERROR']);
    const emptyKey = await submit(betBody(w, '1.00'), '   ');
    expect([emptyKey.status, (await emptyKey.json()).failureCode]).toEqual([400, 'VALIDATION_ERROR']);
    const bad = await submit({ ...betBody(w, '1.00'), money: { amount: '-1', currency: 'BRL' } }, 'b-' + randomUUID());
    expect([bad.status, (await bad.json()).failureCode]).toEqual([400, 'VALIDATION_ERROR']);
  });

  test('unknown wallet is REJECTED WALLET_NOT_FOUND (422), persisted, no ledger, replayable, balance null', async () => {
    const body = betBody({ walletId: randomUUID(), playerId: randomUUID() }, '1.00');
    const key = 'n-' + randomUUID();
    const res = await submit(body, key);
    expect(res.status).toBe(422);
    const out = await res.json();
    expect(out).toEqual({
      transactionId: expect.any(String), status: 'REJECTED', balance: null, failureCode: 'WALLET_NOT_FOUND',
      idempotentReplay: false,
    });
    expect(await sql('select status, failure_code from wager_transactions where id = ?', [out.transactionId]))
      .toEqual([{ status: 'REJECTED', failure_code: 'WALLET_NOT_FOUND' }]);
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [out.transactionId])).toHaveLength(0);
    const again = await submit(body, key);
    expect(again.status).toBe(422);
    expect(await again.json()).toEqual({ ...out, idempotentReplay: true });
  });

  test('playerId that does not own the wallet is 422 WALLET_NOT_FOUND with no balance leak', async () => {
    const w = await newWallet('50.00');
    const res = await submit({ ...betBody(w, '10.00'), playerId: randomUUID() }, 'p-' + randomUUID());
    expect(res.status).toBe(422);
    const out = await res.json();
    expect(out).toMatchObject({ status: 'REJECTED', failureCode: 'WALLET_NOT_FOUND', balance: null });
    expect(await sql('select 1 from wallet_ledger_entries where transaction_id = ?', [out.transactionId])).toHaveLength(0);
    expect((await (await fetch(`${app.url}/wallets/${w.walletId}`)).json()).balance.amount).toBe('50.00');
  });

  test('database refuses a non-rejection transaction for a wallet that does not exist', async () => {
    const orphan = (status: string, failure: string | null) => sql(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash,
         wallet_id, player_id, round_id, game_id, kind, amount_cents, currency, status, failure_code, created_at)
       values (?, 'provider-a', ?, ?, 'h', ?, ?, 'r', 'g', 'BET', 100, 'BRL', ?, ?, now())`,
      [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), status, failure],
    );
    await expect(orphan('PROCESSED', null)).rejects.toThrow(/does not exist/);
    await expect(orphan('REJECTED', 'INSUFFICIENT_FUNDS')).rejects.toThrow(/does not exist/);
    await expect(orphan('REJECTED', 'WALLET_NOT_FOUND')).resolves.toBeDefined();
  });

  test('idempotency key uniqueness is enforced by the database, scoped per provider', async () => {
    const rows = await sql(
      `select indexdef from pg_indexes where tablename = 'wager_transactions'
         and indexname = 'wager_transactions_provider_idempotency_key_uq'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toMatch(/UNIQUE INDEX .* \(provider_id, idempotency_key\)/);
    expect(await sql(`select 1 from pg_indexes where indexname = 'wager_transactions_idempotency_key_uq'`)).toHaveLength(0);
  });
});
