import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createPendingReferenceReprocessor, createPendingReferenceRepository } from '../../src/app.factory';
import { spawnRole, stopAll, type RoleProcess } from '../processes';
import { assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';
import { eventually } from '../infra';

/**
 * Ticket 41: the PENDING_REFERENCE retry limits come from the environment. The API and a real
 * pending-worker process both run with reduced limits, so a reference that never arrives expires
 * after a few quick attempts instead of minutes.
 */
const limits = {
  PENDING_REFERENCE_MAX_ATTEMPTS: '3',
  PENDING_REFERENCE_BACKOFF_BASE_MS: '50',
  PENDING_REFERENCE_BACKOFF_FACTOR: '2',
  PENDING_REFERENCE_BACKOFF_CAP_MS: '200',
};

let app: RunningApp;
let orm: MikroORM;
let worker: RoleProcess;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...testConfig(limits), pendingReferencePollMs: 0 });
  worker = await spawnRole('pending-worker', testConfig(limits), { ...limits, PENDING_REFERENCE_POLL_MS: '50' });
});
afterAll(async () => {
  await stopAll('SIGKILL');
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
const body = (w: TestWallet, kind: string, amount: string, extra: Record<string, unknown> = {}) => ({
  providerId: 'provider-a', externalTransactionId: randomUUID(), playerId: w.playerId, walletId: w.walletId,
  roundId: 'round-1', gameId: 'game-1', kind, money: { amount, currency: 'BRL' }, ...extra,
});
const post = async (url: string, b: { externalTransactionId: string }) => {
  const res = await fetch(`${url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'k-' + b.externalTransactionId },
    body: JSON.stringify(b),
  });
  return { status: res.status, json: await res.json() };
};
const submit = (b: { externalTransactionId: string }) => post(app.url, b);
const balance = async (id: string) => (await (await fetch(`${app.url}/wallets/${id}`)).json()).balance.amount;
const events = async (txId: string) =>
  (await sql('select event_type from outbox_messages where aggregate_id = ? order by occurred_at', [txId]))
    .map((r: any) => r.event_type);
const attempts = async (txId: string) => {
  const [row]: any[] = await sql('select reference_attempts from wager_transactions where id = ?', [txId]);
  return Number(row.reference_attempts);
};

/** Polls the same submission until the worker has resolved it (any answer other than 202). */
const resolved = (dependent: { externalTransactionId: string }) =>
  eventually(async () => {
    const res = await submit(dependent);
    return res.status === 202 ? undefined : res;
  }, 20_000);

describe('PENDING_REFERENCE retry limits from the environment', () => {
  test('the first retry follows PENDING_REFERENCE_BACKOFF_BASE_MS, and a missing reference expires after PENDING_REFERENCE_MAX_ATTEMPTS', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });

    const pending = await submit(refund);
    expect(pending).toMatchObject({ status: 202, json: { status: 'PENDING_REFERENCE' } });
    const [schedule]: any[] = await sql(
      'select round(extract(epoch from (next_reference_attempt_at - pending_reference_since)) * 1000) as ms from wager_transactions where id = ?',
      [pending.json.transactionId],
    );
    expect(Number(schedule.ms)).toBe(50);

    const final = await resolved(refund);
    expect(final).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' } });
    // three lookups ran; the third one expired the reversal and is not stored, so two failed lookups were rescheduled
    expect(await attempts(pending.json.transactionId)).toBe(2);
    expect(await balance(w.walletId)).toBe('100.00');
    expect(await events(pending.json.transactionId)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
  }, 30_000);

  test('PENDING_REFERENCE_TTL_MS ends a pending reversal before its attempts run out', async () => {
    // The limited worker would also claim this test's due rows, so it steps aside: this test drives the reprocessor itself.
    await worker.stop('SIGTERM');
    const ttl = {
      PENDING_REFERENCE_MAX_ATTEMPTS: '1000',
      PENDING_REFERENCE_TTL_MS: '600',
      PENDING_REFERENCE_BACKOFF_BASE_MS: '100',
      PENDING_REFERENCE_BACKOFF_FACTOR: '1',
      PENDING_REFERENCE_BACKOFF_CAP_MS: '100',
    };
    const ttlConfig = testConfig(ttl);
    const ttlApp = await startApp({ ...ttlConfig, pendingReferencePollMs: 0 });
    try {
      const w = await createTestWallet(ttlApp, { amount: '100.00' });
      const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: randomUUID() });
      const pending = await post(ttlApp.url, refund);
      expect(pending).toMatchObject({ status: 202 });

      const reprocessor = createPendingReferenceReprocessor(createPendingReferenceRepository(orm, ttlConfig), ttlConfig);
      await reprocessor.runOnce(new Date(Date.now() + 150));
      expect(await attempts(pending.json.transactionId)).toBe(1);
      const [row]: any[] = await sql('select status from wager_transactions where id = ?', [pending.json.transactionId]);
      expect(row.status).toBe('PENDING_REFERENCE');

      // the TTL has passed: this lookup expires the reversal and stores no attempt
      await reprocessor.runOnce(new Date(Date.now() + 800));
      expect(await attempts(pending.json.transactionId)).toBe(1);
      const replay = await post(ttlApp.url, refund);
      expect(replay).toMatchObject({ status: 422, json: { status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' } });
    } finally {
      await ttlApp.close();
    }
  });
});
