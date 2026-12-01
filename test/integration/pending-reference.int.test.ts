import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createPendingReferenceReprocessor, createPendingReferenceRepository } from '../../src/app.factory';
import { PendingReferenceRepository } from '../../src/infrastructure/wagering/pending-reference.repository';
import { createTestWallet, startApp, testConfig, type RunningApp, type TestWallet, assertLedgerInvariant } from '../harness';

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
const events = async (txId: string) =>
  (await sql('select event_type from outbox_messages where aggregate_id = ? order by occurred_at', [txId]))
    .map((r: any) => r.event_type);
const directions = async (txId: string) =>
  (await sql('select direction from wallet_ledger_entries where transaction_id = ?', [txId])).map((r: any) => r.direction);
const later = (ms: number) => new Date(Date.now() + ms);
const reprocessor = () => createPendingReferenceReprocessor(createPendingReferenceRepository(orm, testConfig()), testConfig());

describe('PENDING_REFERENCE reprocessing', () => {
  test('a reference that arrives rejected ends the pending reversal on the first due sweep, after its backoff', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '500.00');
    const refund = body(w, 'REFUND', '500.00', { referenceExternalTransactionId: bet.externalTransactionId });

    expect(await submit(refund)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect((await submit(bet)).json).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });

    // Arrival of the reference does not wake the reversal: a sweep before its first backoff slot leaves it pending
    await reprocessor().runOnce(new Date());
    expect(await submit(refund)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });

    // the first backoff slot (1s) has passed: the due sweep resolves it against the final reference
    await reprocessor().runOnce(later(2000));

    const replay = await submit(refund);
    expect(replay).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_KIND_INVALID' } });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await events(replay.json.transactionId)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  });

  test('a ROLLBACK of a WIN that would take the wallet below zero is REJECTED with REVERSAL_WOULD_OVERDRAW', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const win = body(w, 'WIN', '25.00', { referenceExternalTransactionId: bet.externalTransactionId });
    const rollback = body(w, 'ROLLBACK', '25.00', { referenceExternalTransactionId: win.externalTransactionId });

    expect(await submit(rollback)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });
    expect((await submit(win)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '85.00' } });
    expect((await submit(body(w, 'BET', '80.00'))).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '5.00' } });

    await reprocessor().runOnce(later(2000));

    const replay = await submit(rollback);
    expect(replay).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REVERSAL_WOULD_OVERDRAW' } });
    expect(await balance(w.walletId)).toBe('5.00');
  });

  test('ROLLBACK delivered before its BET is applied exactly once after the BET arrives', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const rollback = body(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });

    const pending = await submit(rollback);
    expect(pending).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect(await events(pending.json.transactionId)).toEqual(['WagerTransactionPendingReference']);

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    // two worker instances racing over the same due rows
    const a = reprocessor();
    const b = reprocessor();
    await Promise.all([a.runOnce(later(2000)), b.runOnce(later(2000)), a.runOnce(later(2000))]);

    const replay = await submit(rollback);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await directions(pending.json.transactionId)).toEqual(['CREDIT']);
    expect(await events(pending.json.transactionId)).toEqual([
      'WagerTransactionPendingReference', 'WagerTransactionProcessed',
    ]);
  });

  test('REFUND delivered before its BET is applied once the BET arrives', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const refund = body(w, 'REFUND', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });

    expect(await submit(refund)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    await reprocessor().runOnce(later(2000));

    const replay = await submit(refund);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await directions(replay.json.transactionId)).toEqual(['CREDIT']);
  });

  test('WIN with a reference delivered before its BET is applied once the BET arrives', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const win = body(w, 'WIN', '25.00', { referenceExternalTransactionId: bet.externalTransactionId });

    expect(await submit(win)).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    await reprocessor().runOnce(later(2000));

    const replay = await submit(win);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '85.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('85.00');
    expect(await directions(replay.json.transactionId)).toEqual(['CREDIT']);
  });

  test('REFUND not yet due is not touched; missing reference backs off and stays pending', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);
    const rp = reprocessor();
    await rp.runOnce(new Date());
    let [row] = await sql('select status, reference_attempts from wager_transactions where id = ?', [json.transactionId]);
    expect(row).toEqual({ status: 'PENDING_REFERENCE', reference_attempts: 0 });
    await rp.runOnce(later(2000));
    [row] = await sql('select status, reference_attempts from wager_transactions where id = ?', [json.transactionId]);
    expect(row).toEqual({ status: 'PENDING_REFERENCE', reference_attempts: 1 });
  });

  test('reference that never arrives is REJECTED with REFERENCE_NOT_FOUND after the TTL', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);
    await reprocessor().runOnce(later(16 * 60_000));

    const replay = await submit(refund);
    expect(replay).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' } });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await events(json.transactionId)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  });

  test('a PENDING_REFERENCE row cannot lose its retry schedule', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const { json } = await submit(body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() }));

    await expect(sql('update wager_transactions set next_reference_attempt_at = null where id = ?', [json.transactionId]))
      .rejects.toThrow(/wager_transactions_pending_reference_schedule_chk/);
    const [row] = await sql('select status from wager_transactions where id = ?', [json.transactionId]);
    expect(row).toEqual({ status: 'PENDING_REFERENCE' });
  });

  test('the due scan is served by a partial index on next_reference_attempt_at', async () => {
    const [idx]: any[] = await sql(
      `select indexdef from pg_indexes where tablename = 'wager_transactions'
         and indexname = 'wager_transactions_pending_reference_due_idx'`,
    );
    expect(idx.indexdef).toMatch(/\(next_reference_attempt_at\)/);
    expect(idx.indexdef).toMatch(/WHERE .*'PENDING_REFERENCE'/);
  });

  test('a claimed row is leased: another claim does not return it until the lease runs out', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const { json } = await submit(body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() }));
    const repo = new PendingReferenceRepository(orm, testConfig().wagerLockTimeoutMs);
    const t = Date.now();
    const at = (ms: number) => new Date(t + ms);
    const ours = (rows: { id: string }[]) => rows.some((r) => r.id === json.transactionId);

    expect(ours(await repo.claimDue(at(2000), at(62_000), 10_000))).toBe(true);
    expect(ours(await repo.claimDue(at(3000), at(63_000), 10_000))).toBe(false);
    expect(ours(await repo.claimDue(at(62_001), at(122_000), 10_000))).toBe(true);

    // settle the leased rows so nothing is left leased behind this test
    await reprocessor().runOnce(later(16 * 60_000));
    expect(await events(json.transactionId)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  });
});
