import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { scrapeMetrics, startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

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

async function newWallet(amount: string) {
  const playerId = randomUUID();
  const res = await fetch(`${app.url}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });
  return { walletId: (await res.json()).id as string, playerId };
}

async function bet(w: { walletId: string; playerId: string }, amount: string) {
  const ext = randomUUID();
  await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `k-${ext}` },
    body: JSON.stringify({
      providerId: 'provider-r', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
      roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' },
    }),
  });
}

const reconcile = async (walletId: string) => {
  const res = await fetch(`${app.url}/wallets/${walletId}/reconciliation`, { method: 'POST' });
  return { status: res.status, body: await res.json() };
};
const metrics = () => scrapeMetrics(app);

describe('POST /wallets/:walletId/reconciliation', () => {
  test('consistent wallet: stored equals ledger-derived balance', async () => {
    const w = await newWallet('100.00');
    await bet(w, '25.00');
    const r = await reconcile(w.walletId);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      walletId: w.walletId,
      storedBalance: { amount: '75.00', currency: 'BRL' },
      calculatedBalance: { amount: '75.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('divergence is flagged, counted in metrics, and not corrected', async () => {
    const w = await newWallet('100.00');
    await bet(w, '10.00');
    await orm.em.getConnection().execute('update wallets set balance_cents = 9500 where id = ?', [w.walletId]);
    const before = (await metrics()).get('wallet_reconciliation_divergence_total') ?? 0;
    const r = await reconcile(w.walletId);
    expect(r.body).toMatchObject({
      storedBalance: { amount: '95.00' }, calculatedBalance: { amount: '90.00' },
      difference: { amount: '5.00', currency: 'BRL' }, consistent: false, checkedEntries: 2,
    });
    expect((await metrics()).get('wallet_reconciliation_divergence_total')).toBe(before + 1);
    const [row] = await orm.em.getConnection().execute('select balance_cents from wallets where id = ?', [w.walletId]);
    expect(String(row?.balance_cents)).toBe('9500');
    // undo the injected drift so the global balance == ledger invariant (ticket 13) holds
    await orm.em.getConnection().execute('update wallets set balance_cents = 9000 where id = ?', [w.walletId]);
  });

  test('unknown wallet is 404', async () => {
    expect((await reconcile(randomUUID())).status).toBe(404);
  });
});

describe('GET /metrics', () => {
  test('counts the resolved transaction by channel, kind, status and failure code, and times it', async () => {
    const processed = 'wager_transactions_total{channel="http",kind="BET",status="PROCESSED",failure_code=""}';
    const timed = 'wager_processing_duration_seconds_count{channel="http",kind="BET"}';
    const before = (await metrics()).get(processed) ?? 0;
    const timedBefore = (await metrics()).get(timed) ?? 0;
    const w = await newWallet('10.00');
    await bet(w, '1.00');
    const m = await metrics();
    expect(m.get(processed)).toBe(before + 1);
    expect(m.get(timed)).toBe(timedBefore + 1);
  });

  test('counts each reconciliation run', async () => {
    const before = (await metrics()).get('wallet_reconciliations_total') ?? 0;
    const w = await newWallet('10.00');
    await reconcile(w.walletId);
    expect((await metrics()).get('wallet_reconciliations_total')).toBe(before + 1);
  });
});
