import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { exec } from '../../src/infrastructure/wagering/wager-persistence';
import { WageringRepository } from '../../src/infrastructure/wagering/wagering.repository';
import { OutboxPublisher, type EventSink } from '../../src/infrastructure/outbox/outbox.publisher';
import type { OutboxMessage } from '../../src/domain/events/outbox-message';
import { WagerTransactionConsumer } from '../../src/interface/wagering/wagering.consumer';
import { createPendingReferenceReprocessor, createPendingReferenceRepository } from '../../src/app.factory';
import {
  assertLedgerInvariant, createTestQueues, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet,
} from '../harness';

/**
 * Ticket #50 (spec 6.4), Seam 1: each known scenario moves the business metrics of the real stack, read
 * from GET /metrics, by the expected amount and with the expected labels. `channel` tells http, sqs and worker apart.
 * Every assertion is a before/after delta, because the database and the process registry are shared across tests.
 */
type Labels = Record<string, string>;

const config = { ...testConfig(), outboxPollMs: 0, pendingReferencePollMs: 0 };
const DAY_MS = 86_400_000;
let app: RunningApp;
let orm: MikroORM;
let sqs: SQSClient;
let queueUrl: string;
let dlqName: string;
let queueName: string;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(config);
  sqs = new SQSClient({
    region: config.awsRegion, endpoint: config.sqsEndpoint,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const q = await createTestQueues(sqs);
  queueName = q.queueName;
  queueUrl = q.queueUrl;
  dlqName = q.dlqName;
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  sqs?.destroy();
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);

/** Reads one sample by name and exact label set. A series not exposed yet reads as 0. */
function sample(text: string, name: string, labels: Labels = {}): number {
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!m || m[1] !== name) continue;
    const found = Object.fromEntries([...(m[2] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    const same = Object.keys(found).length === Object.keys(labels).length
      && Object.entries(labels).every(([k, v]) => found[k] === v);
    if (same) return Number(m[3]);
  }
  return 0;
}
const expose = async () => (await fetch(`${app.url}/metrics`)).text();

/** Runs `action`, then reports how much each metric series moved while it ran. */
async function measure(action: () => Promise<void>) {
  const before = await expose();
  await action();
  const after = await expose();
  return (name: string, labels: Labels = {}) => sample(after, name, labels) - sample(before, name, labels);
}

const submit = (body: object, key: string) =>
  fetch(`${app.url}/wagering/transactions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  });

const betBody = (w: TestWallet, amount: string, externalTransactionId = randomUUID()) => ({
  providerId: 'provider-m50', externalTransactionId, playerId: w.playerId, walletId: w.walletId,
  roundId: 'round-m50', gameId: 'game-m50', kind: 'BET', money: { amount, currency: w.currency },
});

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

describe('HTTP channel', () => {
  test('a processed BET counts once as PROCESSED and is timed, labelled channel=http', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const d = await measure(async () => { await submit(betBody(w, '1.00'), `k-${randomUUID()}`); });
    const labels = { channel: 'http', kind: 'BET', status: 'PROCESSED', failure_code: '' };
    expect(d('wager_transactions_total', labels)).toBe(1);
    expect(d('wager_processing_duration_seconds_count', { channel: 'http', kind: 'BET' })).toBe(1);
  });

  test('a BET over the balance counts once as REJECTED with INSUFFICIENT_FUNDS', async () => {
    const w = await createTestWallet(app, { amount: '5.00' });
    const d = await measure(async () => { await submit(betBody(w, '50.00'), `k-${randomUUID()}`); });
    expect(d('wager_transactions_total', {
      channel: 'http', kind: 'BET', status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS',
    })).toBe(1);
  });

  test('a replayed Idempotency-Key counts as an idempotent replay, not as a new transaction', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const body = betBody(w, '1.00');
    const key = `k-${randomUUID()}`;
    await submit(body, key);
    const d = await measure(async () => { await submit(body, key); });
    expect(d('idempotent_replays_total', { channel: 'http' })).toBe(1);
    expect(d('wager_transactions_total', { channel: 'http', kind: 'BET', status: 'PROCESSED', failure_code: '' })).toBe(0);
  });

  test('a reused Idempotency-Key with another payload counts as a conflict and as an error', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const key = `k-${randomUUID()}`;
    await submit(betBody(w, '1.00'), key);
    const d = await measure(async () => {
      expect((await submit(betBody(w, '2.00'), key)).status).toBe(409);
    });
    expect(d('idempotency_conflicts_total', { channel: 'http' })).toBe(1);
    expect(d('wager_errors_total', { channel: 'http', failure_code: 'IDEMPOTENCY_CONFLICT' })).toBe(1);
  });

  test('a wallet row lock held past the timeout counts in wallet_lock_timeouts_total', async () => {
    const lockedApp = await startApp({ ...config, wagerLockTimeoutMs: 300 });
    const w = await createTestWallet(app, { amount: '10.00' });
    const release = await holdWalletLock(w.walletId);
    try {
      const before = await expose();
      const res = await fetch(`${lockedApp.url}/wagering/transactions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `k-${randomUUID()}` },
        body: JSON.stringify(betBody(w, '1.00')),
      });
      expect(res.status).toBe(503);
      const after = await expose();
      expect(sample(after, 'wallet_lock_timeouts_total', { channel: 'http' }) - sample(before, 'wallet_lock_timeouts_total', { channel: 'http' })).toBe(1);
      expect(sample(after, 'wager_errors_total', { channel: 'http', failure_code: 'TEMPORARILY_UNAVAILABLE' }))
        .toBeGreaterThan(sample(before, 'wager_errors_total', { channel: 'http', failure_code: 'TEMPORARILY_UNAVAILABLE' }));
    } finally {
      release();
      await lockedApp.close();
    }
  });

  test('a REFUND sent before its BET counts once as PENDING_REFERENCE', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const d = await measure(async () => {
      const res = await submit({
        ...betBody(w, '1.00'), kind: 'REFUND', referenceExternalTransactionId: randomUUID(),
      }, `k-${randomUUID()}`);
      expect(res.status).toBe(202);
    });
    expect(d('wager_transactions_total', {
      channel: 'http', kind: 'REFUND', status: 'PENDING_REFERENCE', failure_code: '',
    })).toBe(1);
  });
});

describe('SQS channel', () => {
  const consumer = () => new WagerTransactionConsumer(
    new WageringRepository(orm, config), sqs,
    { queueName, dlqName, waitTimeSeconds: 1, backoffBaseMs: 0 },
  );
  const send = (body: unknown) => sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl, MessageBody: JSON.stringify(body), MessageGroupId: randomUUID(), MessageDeduplicationId: randomUUID(),
  }));
  const message = (w: TestWallet, over: Record<string, unknown> = {}) => {
    const ext = randomUUID();
    return {
      messageId: `msg-${randomUUID()}`, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
      data: {
        providerId: 'provider-m50', externalTransactionId: ext, idempotencyKey: `provider-m50:${ext}`,
        playerId: w.playerId, walletId: w.walletId, roundId: 'r', gameId: 'g', kind: 'BET',
        money: { amount: '1.00', currency: 'BRL' }, ...over,
      },
    };
  };
  const inboxed = async (messageId: string) =>
    (await sql('select 1 from inbox_messages where message_id = ?', [messageId])).length > 0;
  const drain = async (c: WagerTransactionConsumer, done: () => Promise<boolean>, max = 15) => {
    for (let i = 0; i < max && !(await done()); i++) await c.pollOnce();
  };

  test('a processed BET counts as PROCESSED with channel=sqs', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const msg = message(w);
    const c = consumer();
    await send(msg);
    const d = await measure(async () => { await drain(c, () => inboxed(msg.messageId)); });
    expect(d('wager_transactions_total', { channel: 'sqs', kind: 'BET', status: 'PROCESSED', failure_code: '' })).toBe(1);
  });

  test('a redelivered message counts as an inbox duplicate and an idempotent replay on channel=sqs', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const msg = message(w);
    const c = consumer();
    await send(msg);
    await drain(c, () => inboxed(msg.messageId));
    await send(msg); // same messageId, new SQS deduplication id: a redelivery
    const d = await measure(async () => { await drain(c, async () => false, 2); });
    expect(d('inbox_duplicates_total', { channel: 'sqs' })).toBe(1);
    expect(d('idempotent_replays_total', { channel: 'sqs' })).toBe(1);
  });

  test('an invalid payload is dead-lettered with its failure code as reason', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    const msg = message(w, { money: { amount: 'abc', currency: 'BRL' } });
    const c = consumer();
    await send(msg);
    const d = await measure(async () => { for (let i = 0; i < 3; i++) await c.pollOnce(); });
    expect(d('dlq_messages_total', { reason: 'VALIDATION_ERROR' })).toBe(1);
    expect(d('wager_errors_total', { channel: 'sqs', failure_code: 'VALIDATION_ERROR' })).toBe(1);
  });
});

describe('transactional outbox', () => {
  test('a failed publish counts as result=failed for every unpublished event, and none as published', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    await submit(betBody(w, '1.00'), `k-${randomUUID()}`); // leaves unpublished outbox rows behind
    const [row] = await sql('select count(*)::int as n from outbox_messages where published_at is null');
    const n = Number(row!.n);
    const failing: EventSink = { publish: async (_m: OutboxMessage) => { throw new Error('broker down'); } };
    const d = await measure(async () => {
      await new OutboxPublisher(orm, failing, { batchSize: 1000 }).publishBatch(new Date(Date.now() + DAY_MS));
    });
    expect(d('outbox_publish_attempts_total', { result: 'failed' })).toBe(Number(n));
    expect(d('outbox_publish_attempts_total', { result: 'published' })).toBe(0);
  });
});

describe('reconciliation', () => {
  test('a divergent balance counts in wallet_reconciliation_divergence_total, every run in wallet_reconciliations_total', async () => {
    const w = await createTestWallet(app, { amount: '100.00' });
    await submit(betBody(w, '10.00'), `k-${randomUUID()}`);
    await sql('update wallets set balance_cents = 9500 where id = ?', [w.walletId]);
    const d = await measure(async () => {
      await fetch(`${app.url}/wallets/${w.walletId}/reconciliation`, { method: 'POST' });
    });
    expect(d('wallet_reconciliation_divergence_total')).toBe(1);
    expect(d('wallet_reconciliations_total')).toBe(1);
    await sql('update wallets set balance_cents = 9000 where id = ?', [w.walletId]); // restore the ledger invariant
  });
});

describe('PENDING_REFERENCE worker', () => {
  /**
   * Expires every PENDING_REFERENCE row due now, so an earlier test's leftover reversal is not counted
   * by the sweep under test. One lookup is the whole budget here: a due reversal expires on it.
   */
  async function expireLeftovers() {
    const reprocessor = createPendingReferenceReprocessor(createPendingReferenceRepository(orm, testConfig({ PENDING_REFERENCE_MAX_ATTEMPTS: '1' })), testConfig({ PENDING_REFERENCE_MAX_ATTEMPTS: '1' }));
    while ((await reprocessor.runOnce(new Date(Date.now() + 60_000))) > 0);
  }

  test('a reversal whose reference never arrives counts as expired, labelled channel=worker', async () => {
    await expireLeftovers();
    const w = await createTestWallet(app, { amount: '100.00' });
    const res = await submit({
      ...betBody(w, '10.00'), kind: 'REFUND', referenceExternalTransactionId: randomUUID(),
    }, `k-${randomUUID()}`);
    expect(res.status).toBe(202);
    const reprocessor = createPendingReferenceReprocessor(createPendingReferenceRepository(orm, testConfig({ PENDING_REFERENCE_MAX_ATTEMPTS: '1' })), testConfig({ PENDING_REFERENCE_MAX_ATTEMPTS: '1' }));
    const d = await measure(async () => { await reprocessor.runOnce(new Date(Date.now() + 60_000)); });
    expect(d('pending_reference_expired_total')).toBe(1);
    expect(d('pending_reference_attempts_total')).toBe(1);
    expect(d('wager_transactions_total', {
      channel: 'worker', kind: 'REFUND', status: 'REJECTED', failure_code: 'REFERENCE_NOT_FOUND',
    })).toBe(1);
  });

  test('a lock timeout in the worker counts in wallet_lock_timeouts_total and as a transient error', async () => {
    await expireLeftovers();
    const w = await createTestWallet(app, { amount: '100.00' });
    await submit({
      ...betBody(w, '10.00'), kind: 'REFUND', referenceExternalTransactionId: randomUUID(),
    }, `k-${randomUUID()}`);
    const release = await holdWalletLock(w.walletId);
    try {
      const reprocessor = createPendingReferenceReprocessor(createPendingReferenceRepository(orm, { ...testConfig(), wagerLockTimeoutMs: 300 }), { ...testConfig(), wagerLockTimeoutMs: 300 });
      const d = await measure(async () => { await reprocessor.runOnce(new Date(Date.now() + 60_000)); });
      expect(d('wallet_lock_timeouts_total', { channel: 'worker' })).toBe(1);
      expect(d('pending_reference_transient_errors_total')).toBe(1);
      expect(d('pending_reference_expired_total')).toBe(0);
    } finally {
      release();
    }
  });
});
