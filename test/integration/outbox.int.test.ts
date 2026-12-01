import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { OutboxPublisher, SqsEventSink, type EventSink } from '../../src/infrastructure/outbox/outbox.publisher';
import type { OutboxMessage } from '../../src/domain/events/outbox-message';
import { createTestQueues, startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

const config = { ...testConfig(), outboxPollMs: 0 };
let app: RunningApp;
let orm: MikroORM;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(config);
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, params: unknown[] = []) => orm.em.getConnection().execute(q, params);

async function placeBet(amount: string, initial = '100.00') {
  const playerId = randomUUID();
  const w = await fetch(`${app.url}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount: initial, currency: 'BRL' } }),
  }).then((r) => r.json());
  const ext = randomUUID();
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}` },
    body: JSON.stringify({
      providerId: 'provider-a', externalTransactionId: ext, playerId, walletId: w.id, roundId: 'r', gameId: 'g',
      kind: 'BET', money: { amount, currency: 'BRL' },
    }),
  }).then((r) => r.json());
  return { walletId: w.id as string, transactionId: res.transactionId as string };
}

// Events of this transaction only: the wallet aggregate also carries its OPENING credit's events.
const rowsFor = (walletId: string, txId: string) =>
  sql(
    `select * from outbox_messages where aggregate_id in (?, ?) and payload->'data'->>'transactionId' = ? order by event_type`,
    [walletId, txId, txId],
  );

class RecordingSink implements EventSink {
  published: string[] = [];
  constructor(private readonly delayMs = 0) {}
  async publish(m: OutboxMessage) {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    this.published.push(m.id);
  }
}

describe('transactional outbox', () => {
  test('processed BET writes Processed + WalletBalanceChanged, unpublished after commit', async () => {
    const { walletId, transactionId } = await placeBet('25.00');
    const rows = await rowsFor(walletId, transactionId);
    expect(rows.map((r: any) => r.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    expect(rows.every((r: any) => r.published_at === null)).toBe(true);
    const changed = rows[1];
    expect(changed!.payload.data.balanceAfter).toEqual({ amount: '75.00', currency: 'BRL' });
  });

  test('rejected BET writes only WagerTransactionRejected', async () => {
    const { walletId, transactionId } = await placeBet('500.00');
    const rows = await rowsFor(walletId, transactionId);
    expect(rows.map((r: any) => r.event_type)).toEqual(['WagerTransactionRejected']);
  });

  test('two concurrent publishers publish each message exactly once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { walletId, transactionId } = await placeBet('1.00');
      ids.push(...(await rowsFor(walletId, transactionId)).map((r: any) => r.id));
    }
    const a = new RecordingSink(5);
    const b = new RecordingSink(5);
    await Promise.all([
      new OutboxPublisher(orm, a, { batchSize: 1000 }).publishBatch(),
      new OutboxPublisher(orm, b, { batchSize: 1000 }).publishBatch(),
    ]);
    const all = [...a.published, ...b.published].filter((id) => ids.includes(id));
    expect(all.sort()).toEqual([...ids].sort());
    const rows = await sql(`select published_at from outbox_messages where id in (?)`, [ids]);
    expect(rows.every((r: any) => r.published_at !== null)).toBe(true);
  });

  test('publisher dies after claiming; another instance publishes after the lease expires', async () => {
    const { walletId, transactionId } = await placeBet('2.00');
    const ids = (await rowsFor(walletId, transactionId)).map((r: any) => r.id);
    const crashed = new OutboxPublisher(orm, new RecordingSink(), { batchSize: 1000, leaseMs: 30_000 });
    const claimed = await crashed.claim(new Date()); // ...then the process "dies"
    expect(claimed.map((c) => c.message.id)).toEqual(expect.arrayContaining(ids));

    const survivor = new RecordingSink();
    const other = new OutboxPublisher(orm, survivor, { batchSize: 1000 });
    await other.publishBatch(new Date());
    expect(survivor.published.filter((id) => ids.includes(id))).toEqual([]); // lease still held

    await other.publishBatch(new Date(Date.now() + 31_000));
    expect(survivor.published.filter((id) => ids.includes(id)).sort()).toEqual([...ids].sort());
  });

  test('failed publish is retried with backoff', async () => {
    const { walletId, transactionId } = await placeBet('3.00');
    const ids = (await rowsFor(walletId, transactionId)).map((r: any) => r.id);
    const now = new Date();
    const failing: EventSink = { publish: async () => { throw new Error('broker down'); } };
    await new OutboxPublisher(orm, failing, { batchSize: 1000 }).publishBatch(now);
    const rows = await sql(`select * from outbox_messages where id in (?)`, [ids]);
    for (const r of rows) {
      expect(r.attempts).toBe(1);
      expect(r.published_at).toBeNull();
      expect(new Date(r.next_attempt_at).getTime() - now.getTime()).toBe(1000);
    }
  });

  test('SqsEventSink delivers the envelope to the events queue', async () => {
    const { walletId, transactionId } = await placeBet('4.00');
    const ids = (await rowsFor(walletId, transactionId)).map((r: any) => r.id);
    const sqs = new SQSClient({
      region: config.awsRegion, endpoint: config.sqsEndpoint,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    // Own events queue: the shared one collects every test app's events, so ours could sit past the read window.
    const { queueName: eventsQueue, queueUrl: QueueUrl } = await createTestQueues(sqs);
    const sink = new SqsEventSink(sqs, eventsQueue);
    await new OutboxPublisher(orm, sink, { batchSize: 1000 }).publishBatch(new Date(Date.now() + 10 * 60_000));
    const seen = new Set<string>();
    for (let i = 0; i < 10 && ids.some((id) => !seen.has(id)); i++) {
      const out = await sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }));
      for (const m of out.Messages ?? []) {
        const body = JSON.parse(m.Body!);
        seen.add(body.eventId);
        await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: m.ReceiptHandle! }));
      }
    }
    expect(ids.every((id) => seen.has(id))).toBe(true);
    sqs.destroy();
  });
});
