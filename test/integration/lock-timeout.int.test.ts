import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { exec } from '../../src/infrastructure/wagering/wager-persistence';
import { createTestWallet, startApp, testConfig, type RunningApp, type TestWallet, assertLedgerInvariant } from '../harness';

/**
 * Ticket #24: a wallet lock held beyond lock_timeout surfaces as a transient 503,
 * not a hung request, and nothing is persisted for the rejected attempt.
 */
const LOCK_TIMEOUT_MS = 300;
const config = { ...testConfig(), outboxPollMs: 0, wagerLockTimeoutMs: LOCK_TIMEOUT_MS };
let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  app = await startApp(config);
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);

function bet(w: TestWallet, ext: string) {
  return fetch(`${app.url}/wagering/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}` },
    body: JSON.stringify({
      providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
      roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '10.00', currency: 'BRL' },
    }),
  });
}

/** Holds the wallet row lock in another connection until `release` is called. */
async function holdWalletLock(walletId: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const locked = new Promise<void>((resolve, reject) => {
    orm.em.fork().transactional(async (em) => {
      await exec(em, 'select id from wallets where id = ? for update', [walletId]);
      resolve();
      await released;
    }).catch(reject);
  });
  await locked;
  return release;
}

describe('lock_timeout on the wallet row lock (ticket #24)', () => {
  test('a lock held beyond lock_timeout is a 503 TEMPORARILY_UNAVAILABLE with Retry-After, and nothing is persisted', async () => {
    const w = await createTestWallet(app);
    const ext = randomUUID();
    const release = await holdWalletLock(w.walletId);
    try {
      const started = performance.now();
      const res = await bet(w, ext);
      const elapsed = performance.now() - started;
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
      expect(await res.json()).toMatchObject({ failureCode: 'TEMPORARILY_UNAVAILABLE' });
      expect(elapsed).toBeLessThan(LOCK_TIMEOUT_MS * 10); // bounded by lock_timeout, not hung
    } finally {
      release();
    }

    expect(await sql('select 1 from wager_transactions where external_transaction_id = ?', [ext])).toHaveLength(0);
    const [wallet] = await sql('select balance_cents from wallets where id = ?', [w.walletId]);
    expect(String(wallet!.balance_cents)).toBe('10000');
  });

  test('after the lock is released, the same key is processed once', async () => {
    const w = await createTestWallet(app);
    const ext = randomUUID();
    const release = await holdWalletLock(w.walletId);
    const first = await bet(w, ext);
    release();
    expect(first.status).toBe(503);

    const retry = await bet(w, ext);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' } });
  });
});
