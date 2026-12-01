import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { PendingReferenceReprocessor } from '../../src/application/wagering/pending-reference.reprocessor';
import { PendingReferenceRepository } from '../../src/infrastructure/wagering/pending-reference.repository';
import { registry } from '../../src/infrastructure/observability/metrics';
import { eventually } from '../infra';
import { assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';

/**
 * Ticket 43: the pending-worker's claims are fenced by a lease token, a transient failure rolls back only
 * its own row and consumes no attempt, and the reprocessor's counters record retries, expirations, lease
 * losses and transient rollbacks. The reprocessor runs in-process here, driven claim by claim, so each
 * interleaving is deterministic.
 */
let app: RunningApp;
let orm: MikroORM;
const config = testConfig();
const policy = config.pendingReferencePolicy;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...config, pendingReferencePollMs: 0 });
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
const later = (ms: number) => new Date(Date.now() + ms);
const repo = (lockTimeoutMs = config.wagerLockTimeoutMs) => new PendingReferenceRepository(orm, lockTimeoutMs);
const sweepWith = (repository: PendingReferenceRepository, cfg = config, batchSize = 1000) =>
  new PendingReferenceReprocessor(repository, {
    policy: cfg.pendingReferencePolicy, batchSize, leaseMs: cfg.pendingReferenceLeaseMs,
  });

/** A REFUND whose BET has not arrived: stored PENDING_REFERENCE by the API. */
async function submitPendingRefund(w: TestWallet): Promise<string> {
  const externalTransactionId = randomUUID();
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'k-' + externalTransactionId },
    body: JSON.stringify({
      providerId: 'provider-a', externalTransactionId, playerId: w.playerId, walletId: w.walletId,
      roundId: 'round-1', gameId: 'game-1', kind: 'REFUND', money: { amount: '10.00', currency: 'BRL' },
      referenceExternalTransactionId: randomUUID(),
    }),
  });
  const json = (await res.json()) as { status: string; transactionId: string };
  if (res.status !== 202 || json.status !== 'PENDING_REFERENCE') throw new Error(`expected 202, got ${res.status}`);
  return json.transactionId;
}

async function rowOf(txId: string) {
  const [row]: any[] = await sql(
    'select status, reference_attempts from wager_transactions where id = ?', [txId],
  );
  return { status: row.status as string, attempts: Number(row.reference_attempts) };
}

const balanceOf = async (w: TestWallet) => (await (await fetch(`${app.url}/wallets/${w.walletId}`)).json()).balance.amount;

/** Holds the wallet's row lock in an open transaction, as a concurrent ledger writer would. */
async function holdWallet(walletId: string) {
  const trx = await orm.em.getConnection().getKnex().transaction();
  await trx.raw('select id from wallets where id = ? for update', [walletId]);
  return trx;
}

/** Current value of a counter in this process's registry (0 when it was never incremented). */
async function counter(name: string): Promise<number> {
  const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === name);
  return metric?.values.reduce((sum, v) => sum + v.value, 0) ?? 0;
}

describe('pending-worker claims are fenced by their lease token', () => {
  test('a claim whose lease ran out while it waited for the wallet lock does not repeat the lookup', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const txId = await submitPendingRefund(w);
    const reprocessor = sweepWith(repo());
    const t0 = later(5_000);

    // Worker A leases the row, then blocks on the wallet lock held by a concurrent writer.
    const stale = (await repo().claimDue(t0, new Date(t0.getTime() + 30_000), 1000)).find((c) => c.id === txId)!;
    expect(stale.leaseToken).toBeTruthy();
    const holder = await holdWallet(w.walletId);
    const lostBefore = await counter('pending_reference_lease_lost_total');
    try {
      const staleRun = reprocessor.reprocess(stale, t0);
      await Bun.sleep(200);
      // The lease has run out: worker B claims the same row and also blocks on the lock.
      const takeover = reprocessor.runOnce(new Date(t0.getTime() + 31_000));
      await Bun.sleep(300);
      await holder.commit();
      await Promise.all([staleRun, takeover]);
    } finally {
      if (!holder.isCompleted()) await holder.rollback();
    }

    // Exactly one lookup was made for this row, however the two claims interleaved.
    expect(await rowOf(txId)).toEqual({ status: 'PENDING_REFERENCE', attempts: 1 });
    expect(await counter('pending_reference_lease_lost_total')).toBeGreaterThan(lostBefore);
    const [wallet]: any[] = await sql('select balance_cents from wallets where id = ?', [w.walletId]);
    expect(Number(wallet.balance_cents)).toBe(10000);
  }, 30_000);
});

describe('a transient failure rolls back only its own row', () => {
  test('a lock timeout on one row leaves its attempts unchanged and the rest of the batch is processed', async () => {
    const blocked = await createTestWallet(app, { amount: '100.00' });
    const free = await createTestWallet(app, { amount: '100.00' });
    const blockedTx = await submitPendingRefund(blocked);
    const freeTx = await submitPendingRefund(free);
    const t0 = later(5_000);
    const holder = await holdWallet(blocked.walletId);
    const transientBefore = await counter('pending_reference_transient_errors_total');
    try {
      // The lock wait is bounded at 200 ms, so the blocked row fails with lock_not_available (transient).
      await expect(sweepWith(repo(200)).runOnce(t0)).resolves.toBeGreaterThanOrEqual(2);
    } finally {
      await holder.rollback();
    }

    expect(await rowOf(blockedTx)).toEqual({ status: 'PENDING_REFERENCE', attempts: 0 });
    expect(await rowOf(freeTx)).toEqual({ status: 'PENDING_REFERENCE', attempts: 1 });
    expect(await counter('pending_reference_transient_errors_total')).toBeGreaterThan(transientBefore);

    // Once its lease runs out, the rolled-back row is due again and its first lookup is counted now.
    await sweepWith(repo()).runOnce(new Date(t0.getTime() + config.pendingReferenceLeaseMs + 1000));
    expect(await rowOf(blockedTx)).toEqual({ status: 'PENDING_REFERENCE', attempts: 1 });
  }, 30_000);

  test('a connection the server terminates mid-sweep rolls its row back and consumes no attempt', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const txId = await submitPendingRefund(w);
    const t0 = later(5_000);
    const holder = await holdWallet(w.walletId);
    const holderPid = (await holder.raw('select pg_backend_pid() as pid')).rows[0].pid as number;
    const transientBefore = await counter('pending_reference_transient_errors_total');
    try {
      // The sweep queues behind the wallet lock (long wait), so its connection is idle in a lock wait.
      const sweep = sweepWith(repo(60_000)).runOnce(t0);
      const queued = await eventually(async () => {
        const [row]: any[] = await sql(
          `select pid from pg_stat_activity
            where wait_event_type = 'Lock' and pid <> ? and query ilike '%from wallets%for update%'`,
          [holderPid],
        );
        return row?.pid as number | undefined;
      });
      // The server drops that connection: the sweep sees a connection failure, not a lock timeout.
      await sql('select pg_terminate_backend(?)', [queued]);
      await expect(sweep).resolves.toBeGreaterThanOrEqual(1);
    } finally {
      await holder.rollback();
    }

    expect(await rowOf(txId)).toEqual({ status: 'PENDING_REFERENCE', attempts: 0 });
    expect(await counter('pending_reference_transient_errors_total')).toBeGreaterThan(transientBefore);
    expect(await balanceOf(w)).toBe('100.00');

    await sweepWith(repo()).runOnce(new Date(t0.getTime() + config.pendingReferenceLeaseMs + 1000));
    expect(await rowOf(txId)).toEqual({ status: 'PENDING_REFERENCE', attempts: 1 });
  }, 60_000);
});

describe('batch size and counters', () => {
  test('one sweep claims no more rows than its batch size', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    await submitPendingRefund(w);
    await submitPendingRefund(w);
    await submitPendingRefund(w);
    const claimed = await repo().claimDue(later(5_000), later(40_000), 2);
    expect(claimed).toHaveLength(2);
    // One claim, one token: every row it leases carries the same token.
    expect(claimed.every((c) => c.leaseToken.length > 0)).toBe(true);
    expect(new Set(claimed.map((c) => c.leaseToken)).size).toBe(1);
  });

  test('giving up on a missing reference counts an expiration, and the expiring lookup is not stored as an attempt', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    const txId = await submitPendingRefund(w);
    const expiredBefore = await counter('pending_reference_expired_total');
    const oneShot = { ...policy, maxAttempts: 1 };
    await sweepWith(repo(), { ...config, pendingReferencePolicy: oneShot }).runOnce(later(5_000));

    expect(await rowOf(txId)).toEqual({ status: 'REJECTED', attempts: 0 });
    // Rows left due by the earlier tests of this file expire in the same sweep, so the counter rises by at least one.
    expect(await counter('pending_reference_expired_total')).toBeGreaterThanOrEqual(expiredBefore + 1);
    expect(await balanceOf(w)).toBe('100.00');
  });
});
