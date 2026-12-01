import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { spawnRole, spawnRoles, stopAll, type RoleProcess } from '../processes';
import { assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';
import { eventually } from '../infra';

/**
 * Ticket 43: several real `pending-worker` processes sharing one Postgres resolve the same pending
 * reversals, and a worker killed mid-batch does not cost the batch its exactly-once outcome.
 * Each REFUND is sent before its BET (PENDING_REFERENCE), then the BET arrives and the workers resolve it.
 */
let app: RunningApp;
let orm: MikroORM;
const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);
/**
 * Reduced retry limits for the API and every worker. Arrival of a BET does not wake its REFUNDs, so a
 * REFUND that missed its lookup waits the backoff: at the default 1 s doubling to 60 s that is far longer
 * than the test allows. The cap stays small, and the attempt limit is high so no REFUND expires while its
 * BET is still on its way.
 */
const BACKOFF = {
  PENDING_REFERENCE_BACKOFF_BASE_MS: '50',
  PENDING_REFERENCE_BACKOFF_CAP_MS: '500',
  PENDING_REFERENCE_MAX_ATTEMPTS: '1000',
};
const config = testConfig(BACKOFF);
const WORKER_ENV = { PENDING_REFERENCE_POLL_MS: '50', PENDING_REFERENCE_BATCH_SIZE: '5', ...BACKOFF };
/** A short lease so a killed worker's rows are due again within seconds (default is 30 s). */
const KILL_ENV = { ...WORKER_ENV, PENDING_REFERENCE_LEASE_MS: '2000' };

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...config, pendingReferencePollMs: 0 });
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

async function submit(b: { externalTransactionId: string; walletId: string }) {
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'k-' + b.externalTransactionId },
    body: JSON.stringify(b),
  });
  return { status: res.status, json: (await res.json()) as { status: string; transactionId: string } };
}

const balance = async (id: string) => (await (await fetch(`${app.url}/wallets/${id}`)).json()).balance.amount as string;

/** Sends a REFUND of `bet` before the BET exists: stored PENDING_REFERENCE. Returns the REFUND's row id. */
async function refundBeforeBet(w: TestWallet, bet: { externalTransactionId: string }) {
  const refund = body(w, 'REFUND', '10.00', { referenceExternalTransactionId: bet.externalTransactionId });
  const res = await submit(refund);
  if (res.status !== 202) throw new Error(`expected 202, got ${res.status}`);
  return res.json.transactionId;
}

/** Counts pending rows among these ids; zero once every REFUND has an outcome. */
const stillPending = async (ids: string[]) =>
  Number((await sql(
    `select count(*)::int as n from wager_transactions where id = any(?::uuid[]) and status = 'PENDING_REFERENCE'`,
    [`{${ids.join(',')}}`],
  ))[0]!.n);

/**
 * Asserts that every REFUND was applied exactly once: one ledger entry and one processed event. A lookup
 * that ran before its BET arrived is a legitimate miss, so the attempt count is not asserted here.
 */
async function expectEachRefundAppliedOnce(ids: string[]) {
  for (const id of ids) {
    const [row]: any[] = await sql('select status from wager_transactions where id = ?', [id]);
    expect(row.status).toBe('PROCESSED');
    const [entries]: any[] = await sql('select count(*)::int as n from wallet_ledger_entries where transaction_id = ?', [id]);
    expect(entries.n).toBe(1);
    const [events]: any[] = await sql(
      `select count(*)::int as n from outbox_messages where aggregate_id = ? and event_type = 'WagerTransactionProcessed'`, [id],
    );
    expect(events.n).toBe(1);
  }
}

describe('three pending-worker instances', () => {
  test('resolve every pending REFUND exactly once', async () => {
    const wallets = await Promise.all([0, 1, 2, 3].map(() => createTestWallet(app, { amount: '100.00' })));
    const pairs: { w: TestWallet; bet: { externalTransactionId: string; walletId: string }; refundId: string }[] = [];
    for (const w of wallets) {
      for (let i = 0; i < 8; i++) {
        const bet = body(w, 'BET', '10.00') as { externalTransactionId: string; walletId: string };
        pairs.push({ w, bet, refundId: await refundBeforeBet(w, bet) });
      }
    }
    const ids = pairs.map((p) => p.refundId);

    const workers: RoleProcess[] = await spawnRoles('pending-worker', 3, config, WORKER_ENV);
    try {
      for (const p of pairs) expect((await submit(p.bet)).status).toBe(200);
      await eventually(async () => ((await stillPending(ids)) === 0 ? true : undefined), 60_000);
    } finally {
      await Promise.all(workers.map((w) => w.stop('SIGTERM')));
    }

    await expectEachRefundAppliedOnce(ids);
    // Each wallet: eight BETs debited 10.00 and eight REFUNDs credited it back.
    for (const w of wallets) expect(await balance(w.walletId)).toBe('100.00');
  }, 90_000);

  test('a worker killed mid-batch with SIGKILL is replaced: after the lease runs out the rows resolve exactly once', async () => {
    const free = await createTestWallet(app, { amount: '100.00' });
    const held = await createTestWallet(app, { amount: '100.00' });
    const refunds: string[] = [];
    const bets: { externalTransactionId: string; walletId: string }[] = [];
    for (const w of [free, held]) {
      for (let i = 0; i < 5; i++) {
        const bet = body(w, 'BET', '10.00') as { externalTransactionId: string; walletId: string };
        refunds.push(await refundBeforeBet(w, bet));
        bets.push(bet);
      }
    }
    // The BETs are processed now, so every REFUND is due. The lock of `held` is taken only after its BETs ran.
    for (const bet of bets) expect((await submit(bet)).status).toBe(200);

    const holder = await orm.em.getConnection().getKnex().transaction();
    await holder.raw('select id from wallets where id = ? for update', [held.walletId]);
    let victim: RoleProcess | undefined;
    try {
      // Long lock wait: the rows of `held` block in the victim and stay leased when it dies.
      victim = await spawnRole('pending-worker', config, { ...KILL_ENV, PENDING_REFERENCE_BATCH_SIZE: '10', WAGER_LOCK_TIMEOUT_MS: '60000' });
      await Bun.sleep(1000);
      expect((await victim.stop('SIGKILL')).signalCode).toBe('SIGKILL');
    } finally {
      await holder.commit();
    }

    // The victim's leases run out after KILL_ENV's 2 s lease; the replacements then take over whatever is still pending.
    const survivors = await spawnRoles('pending-worker', 2, config, KILL_ENV);
    try {
      await eventually(async () => ((await stillPending(refunds)) === 0 ? true : undefined), 90_000);
    } finally {
      await Promise.all(survivors.map((w) => w.stop('SIGTERM')));
    }

    await expectEachRefundAppliedOnce(refunds);
    expect(await balance(free.walletId)).toBe('100.00');
    expect(await balance(held.walletId)).toBe('100.00');
  }, 150_000);
});
