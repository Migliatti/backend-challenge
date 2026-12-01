import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createTestWallet, scrapeMetrics, startApp, testConfig, type RunningApp } from '../harness';

/**
 * Spec 6.3: the gauges that mirror the database are sampled periodically by the role that owns
 * them. `outbox_*` on the outbox role, `pending_reference_transactions` on the pending-worker role.
 * Each test seeds rows through the database or the API, then waits for `/metrics` to agree with a
 * count taken from the database.
 */
let orm: MikroORM;
let api: RunningApp;
let outbox: RunningApp;
let pendingWorker: RunningApp;

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
/** Runs a `select count(*) as pending ...` query and returns the count. */
const countPending = async (query: string): Promise<number> => Number((await sql(query))[0]?.pending ?? 0);
const OUTBOX_PENDING = 'select count(*) as pending from outbox_messages where published_at is null';
const PENDING_REFERENCE = "select count(*) as pending from wager_transactions where status = 'PENDING_REFERENCE'";

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  api = await startApp({ ...testConfig(), role: 'api' });
  outbox = await startApp({ ...testConfig(), role: 'outbox', outboxPollMs: 0 });
  pendingWorker = await startApp({ ...testConfig(), role: 'pending-worker', pendingReferencePollMs: 0 });
});
afterAll(async () => {
  await outbox?.close();
  await pendingWorker?.close();
  await api?.close();
  await orm?.close(true);
});

/** Retries `check` until it passes or the timeout runs out: the gauges are sampled once a second. */
async function waitFor(check: () => Promise<void>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe('outbox gauges, sampled on the outbox role', () => {
  test('outbox_pending_events and outbox_lag_seconds reflect the outbox table', async () => {
    const seeded = 3;
    for (let i = 0; i < seeded; i++) {
      await sql(
        `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at)
         values (?, ?, 'GaugeTest', '{}'::jsonb, now() - interval '30 seconds', 0, now())`,
        [randomUUID(), randomUUID()],
      );
    }
    try {
      await waitFor(async () => {
        const pending = await countPending(OUTBOX_PENDING);
        const m = await scrapeMetrics(outbox);
        expect(m.get('outbox_pending_events')).toBe(pending);
        expect(m.get('outbox_lag_seconds')).toBeGreaterThanOrEqual(25);
      });
    } finally {
      await sql(`delete from outbox_messages where event_type = 'GaugeTest'`);
    }

    await waitFor(async () => {
      expect((await scrapeMetrics(outbox)).get('outbox_pending_events')).toBe(await countPending(OUTBOX_PENDING));
    });
  });
});

describe('pending-reference gauge, sampled on the pending-worker role', () => {
  test('pending_reference_transactions counts the PENDING_REFERENCE transactions in the database', async () => {
    const w = await createTestWallet(api, { amount: '50.00' });
    const externalTransactionId = randomUUID();
    const res = await fetch(`${api.url}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `k-${externalTransactionId}` },
      body: JSON.stringify({
        providerId: 'provider-gauge', externalTransactionId, playerId: w.playerId, walletId: w.walletId,
        roundId: 'round-g', gameId: 'game-g', kind: 'ROLLBACK', money: { amount: '5.00', currency: w.currency },
        referenceExternalTransactionId: randomUUID(),
      }),
    });
    expect(res.status).toBe(202);

    await waitFor(async () => {
      const pending = await countPending(PENDING_REFERENCE);
      expect(pending).toBeGreaterThanOrEqual(1);
      expect((await scrapeMetrics(pendingWorker)).get('pending_reference_transactions')).toBe(pending);
    });
  });
});
