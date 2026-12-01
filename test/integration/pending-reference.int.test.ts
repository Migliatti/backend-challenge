import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { PendingReferenceReprocessor } from '../../src/application/wagering/pending-reference.reprocessor';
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
const later = (ms: number) => new Date(Date.now() + ms);

describe('PENDING_REFERENCE reprocessing', () => {
  test('ROLLBACK delivered before its BET is applied exactly once after the BET arrives', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const bet = body(w, 'BET', '40.00');
    const rollback = body(w, 'ROLLBACK', '40.00', { referenceExternalTransactionId: bet.externalTransactionId });

    const pending = await submit(rollback);
    expect(pending).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    expect(await events(pending.json.transactionId)).toEqual(['WagerTransactionPendingReference']);

    expect((await submit(bet)).json).toMatchObject({ status: 'PROCESSED', balance: { amount: '60.00' } });

    // two worker instances racing over the same due rows
    const a = new PendingReferenceReprocessor(new PendingReferenceRepository(orm));
    const b = new PendingReferenceReprocessor(new PendingReferenceRepository(orm));
    await Promise.all([a.runOnce(later(2000)), b.runOnce(later(2000)), a.runOnce(later(2000))]);

    const replay = await submit(rollback);
    expect(replay).toMatchObject({
      status: 200, json: { status: 'PROCESSED', balance: { amount: '100.00' }, idempotentReplay: true },
    });
    expect(await balance(w.walletId)).toBe('100.00');
    const ledger = await sql('select direction from wallet_ledger_entries where transaction_id = ?', [pending.json.transactionId]);
    expect(ledger).toEqual([{ direction: 'CREDIT' }]);
    expect(await events(pending.json.transactionId)).toEqual([
      'WagerTransactionPendingReference', 'WagerTransactionProcessed',
    ]);
  });

  test('REFUND not yet due is not touched; missing reference backs off and stays pending', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);
    const rp = new PendingReferenceReprocessor(new PendingReferenceRepository(orm));
    await rp.runOnce(new Date());
    let [row] = await sql('select status, pending_attempts from wager_transactions where id = ?', [json.transactionId]);
    expect(row).toEqual({ status: 'PENDING_REFERENCE', pending_attempts: 0 });
    await rp.runOnce(later(2000));
    [row] = await sql('select status, pending_attempts from wager_transactions where id = ?', [json.transactionId]);
    expect(row).toEqual({ status: 'PENDING_REFERENCE', pending_attempts: 1 });
  });

  test('reference that never arrives is REJECTED with REFERENCE_NOT_FOUND after the TTL', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
    const { json } = await submit(refund);
    await new PendingReferenceReprocessor(new PendingReferenceRepository(orm)).runOnce(later(16 * 60_000));

    const replay = await submit(refund);
    expect(replay).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' } });
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await events(json.transactionId)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  });
});
