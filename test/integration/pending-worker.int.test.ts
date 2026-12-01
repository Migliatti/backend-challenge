import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { spawnRole, stopAll } from '../processes';
import { assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';
import { eventually } from '../infra';

/**
 * Ticket 40: the real `pending-worker` process (ROLE=pending-worker, its own OS process) resolves
 * reversals and wins that arrived before their BET, against the real Postgres. The API runs
 * in-process with its own worker disabled, so only the spawned process reprocesses.
 */
let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...testConfig(), pendingReferencePollMs: 0 });
  await spawnRole('pending-worker', testConfig(), { PENDING_REFERENCE_POLL_MS: '100' });
});
afterAll(async () => {
  await stopAll('SIGKILL');
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const body = (w: TestWallet, kind: string, amount: string, extra: Record<string, unknown> = {}) => ({
  providerId: 'provider-a', externalTransactionId: randomUUID(), playerId: w.playerId, walletId: w.walletId,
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
const balance = async (id: string) => (await (await fetch(`${app.url}/wallets/${id}`)).json()).balance.amount;
const directions = async (txId: string) =>
  (await orm.em.getConnection().execute('select direction from wallet_ledger_entries where transaction_id = ?', [txId]))
    .map((r: any) => r.direction);

/** Polls the same submission until the worker has resolved it (any answer other than 202). */
const resolved = (dependent: { externalTransactionId: string }) =>
  eventually(async () => {
    const res = await submit(dependent);
    return res.status === 202 ? undefined : res;
  }, 20_000);

describe('pending-worker process', () => {
  test('a REFUND sent before its BET is applied by the worker once the BET is processed', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const refund = body(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(await submit(refund)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    const replay = await resolved(refund);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await directions(replay.json.transactionId)).toEqual(['CREDIT']);
  }, 30_000);

  test('a ROLLBACK sent before its BET is applied by the worker once the BET is processed', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const rollback = body(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(await submit(rollback)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    const replay = await resolved(rollback);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await directions(replay.json.transactionId)).toEqual(['CREDIT']);
  }, 30_000);

  test('two REFUNDs of the same BET sent before it: the worker applies one and rejects the other as REFERENCE_ALREADY_REVERSED', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const first = body(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    const second = body(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(await submit(first)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect(await submit(second)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    // Both reversals are due together: whichever the worker reaches first wins, the other sees the reversal.
    const [a, b] = await Promise.all([resolved(first), resolved(second)]);
    const applied = [a, b].filter((r) => r.status === 200);
    const rejected = [a, b].filter((r) => r.status === 422);
    expect(applied).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const won = applied[0]!;
    const lost = rejected[0]!;
    expect(lost.json).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_ALREADY_REVERSED' });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await directions(won.json.transactionId)).toEqual(['CREDIT']);
    expect(await directions(lost.json.transactionId)).toEqual([]);
  }, 30_000);

  test('a WIN with a reference sent before its BET is applied by the worker once the BET is processed', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const win = body(w, 'WIN', '25.00', { referenceExternalTransactionId: bet.externalTransactionId });
    expect(await submit(win)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    const replay = await resolved(win);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '85.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('85.00');
    expect(await directions(replay.json.transactionId)).toEqual(['CREDIT']);
  }, 30_000);
});
