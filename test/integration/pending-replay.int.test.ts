import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { PendingReferenceReprocessor } from '../../src/application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../src/infrastructure/wagering/pending-reference.repository';
import { createTestWallet, startApp, testConfig, type RunningApp, type TestWallet, assertLedgerInvariant } from '../harness';

/**
 * Ticket 42: what the Provider observes for a transaction parked in PENDING_REFERENCE. Replays of a
 * pending submission answer 202 with idempotentReplay, a replay after resolution returns the final
 * outcome with the balance observed at resolution, and the GET lookups show the retry progress while
 * the transaction is pending. The reprocessor is driven by hand (pendingReferencePollMs: 0).
 */
let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...testConfig(), pendingReferencePollMs: 0 });
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
const body = (w: TestWallet, kind: string, amount: string, extra: Record<string, unknown> = {}) => ({
  providerId: 'provider-replay', externalTransactionId: randomUUID(), playerId: w.playerId, walletId: w.walletId,
  roundId: 'round-1', gameId: 'game-1', kind, money: { amount, currency: 'BRL' }, ...extra,
});
const submit = async (b: { externalTransactionId: string }) => {
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'k-' + b.externalTransactionId },
    body: JSON.stringify(b),
  });
  return { status: res.status, json: await res.json() };
};
const get = async (path: string) => {
  const res = await fetch(`${app.url}${path}`);
  return { status: res.status, json: await res.json() };
};
const balance = async (w: TestWallet) => (await get(`/wallets/${w.walletId}`)).json.balance.amount;
const later = (ms: number) => new Date(Date.now() + ms);
const policy = testConfig().pendingReferencePolicy;
const reprocessor = () => new PendingReferenceReprocessor(new PendingReferenceRepository(orm, policy), policy);

/** wallet.balance must equal the balance rebuilt from its ledger entries (ticket 13 invariant, per test). */
async function expectBalanceMatchesLedger(w: TestWallet): Promise<void> {
  const row = (await sql(
    `select w.balance_cents::text as balance,
            coalesce((select sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end)
                        from wallet_ledger_entries l where l.wallet_id = w.id), 0)::text as rebuilt
       from wallets w where w.id = ?`,
    [w.walletId],
  ))[0] as { balance: string; rebuilt: string };
  expect(row.balance).toBe(row.rebuilt);
}

describe('replay of a PENDING_REFERENCE submission', () => {
  test('resending while pending answers 202 PENDING_REFERENCE as an idempotent replay of the same transaction', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const first = await submit(refund);
    expect(first).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE', idempotentReplay: false } });

    const replay = await submit(refund);
    expect(replay).toMatchObject({
      status: 202,
      json: { transactionId: first.json.transactionId, status: 'PENDING_REFERENCE', idempotentReplay: true },
    });

    await reprocessor().runOnce(later(2000)); // a missed lookup keeps it pending
    expect(await submit(refund)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE', idempotentReplay: true } });
    expect(await balance(w)).toBe('100.00');
    await expectBalanceMatchesLedger(w);
  });

  test('resending after the reference arrived and was reversed answers the final 200, not the pending 202', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const rollback = body(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(rollback)).status).toBe(202);
    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    await reprocessor().runOnce(later(2000));

    expect(await submit(rollback)).toMatchObject({
      status: 200, json: { status: 'PROCESSED', idempotentReplay: true, balance: { amount: '100.00' } },
    });
    await expectBalanceMatchesLedger(w);
  });

  test('a replay after resolution shows the balance observed at resolution, not the current balance', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const rollback = body(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect((await submit(rollback)).status).toBe(202);
    expect((await submit(bet)).json.balance).toEqual({ amount: '60.00', currency: 'BRL' });

    await reprocessor().runOnce(later(2000)); // resolved here: balance 100.00
    expect((await submit(body(w, 'BET', '30.00'))).json.balance).toEqual({ amount: '70.00', currency: 'BRL' });
    expect(await balance(w)).toBe('70.00');

    expect(await submit(rollback)).toMatchObject({
      status: 200, json: { idempotentReplay: true, balance: { amount: '100.00', currency: 'BRL' } },
    });
    await expectBalanceMatchesLedger(w);
  });

  test('an expired reference is terminal: a replay returns the REFERENCE_NOT_FOUND rejection with the balance at expiry', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    expect((await submit(refund)).status).toBe(202);

    await reprocessor().runOnce(later(16 * 60_000));
    expect(await submit(body(w, 'BET', '5.00'))).toMatchObject({ status: 200 });
    expect(await balance(w)).toBe('95.00');

    expect(await submit(refund)).toMatchObject({
      status: 422,
      json: {
        status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND', idempotentReplay: true,
        balance: { amount: '100.00', currency: 'BRL' },
      },
    });
    await expectBalanceMatchesLedger(w);
  });
});

describe('GET lookups show the retry progress of a pending transaction', () => {
  test('by id and by provider/external id: status, attempts and next attempt while pending', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);

    const byId = await get(`/wagering/transactions/${json.transactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.json).toMatchObject({ transactionId: json.transactionId, status: 'PENDING_REFERENCE', referenceAttempts: 0 });
    expect(Number.isNaN(Date.parse(byId.json.nextReferenceAttemptAt))).toBe(false);

    const byExt = await get(`/providers/provider-replay/wagering/transactions/${refund.externalTransactionId}`);
    expect(byExt.json).toEqual(byId.json);
    await expectBalanceMatchesLedger(w);
  });

  test('attempts grow and the next attempt moves forward after each missed lookup', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);
    const path = `/wagering/transactions/${json.transactionId}`;
    const first = (await get(path)).json;

    await reprocessor().runOnce(later(2000));
    const second = (await get(path)).json;

    expect(first.referenceAttempts).toBe(0);
    expect(second).toMatchObject({ status: 'PENDING_REFERENCE', referenceAttempts: 1 });
    expect(Date.parse(second.nextReferenceAttemptAt)).toBeGreaterThan(Date.parse(first.nextReferenceAttemptAt));
    await expectBalanceMatchesLedger(w);
  });

  test('progress fields are omitted once the transaction is resolved', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);

    await reprocessor().runOnce(later(16 * 60_000));

    const resolved = (await get(`/wagering/transactions/${json.transactionId}`)).json;
    expect(resolved).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' });
    expect(resolved).not.toHaveProperty('referenceAttempts');
    expect(resolved).not.toHaveProperty('nextReferenceAttemptAt');
    await expectBalanceMatchesLedger(w);
  });
});
