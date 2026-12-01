import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ReceiveMessageCommand, SendMessageCommand, SQSClient, type Message } from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createTestQueues, createTestWallet, startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';
import { spawnRole, stopAll, type RoleProcess } from '../processes';
import { eventually } from '../infra';

/**
 * Spec 6 / ticket #48, seam 2: the stdout of real processes. The correlation id of an HTTP request
 * (api), of a queue message (consumer) and of a reference attempt (pending-worker) is stamped on the
 * lines of that unit of work, and on the outbox lines of the events it wrote. No money reaches a line.
 */
const config = testConfig();
const LOG = (instanceId: string, extra: Record<string, string> = {}) => ({ LOG_LEVEL: 'info', INSTANCE_ID: instanceId, ...extra });
const AMOUNT = '17.31';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let app: RunningApp;
let orm: MikroORM;
let sqs: SQSClient;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp({ ...config, outboxPollMs: 0, pendingReferencePollMs: 0 });
  sqs = new SQSClient({
    region: config.awsRegion, endpoint: config.sqsEndpoint,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
});
afterAll(async () => {
  await stopAll('SIGKILL');
  await app?.close();
  await orm?.close(true);
  sqs?.destroy();
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);
const lines = (out: string) => out.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, any>);
const bet = (walletId: string, playerId: string, externalTransactionId: string) => ({
  providerId: 'provider-a', externalTransactionId, playerId, walletId, roundId: 'round-48', gameId: 'game-48',
  kind: 'BET', money: { amount: AMOUNT, currency: 'BRL' },
});

/** Outbox rows written under this correlation id, once every one of them is published. */
const publishedFor = (correlationId: string) => eventually(async () => {
  const rows = (await sql(
    'select id, event_type, published_at from outbox_messages where correlation_id = ?', [correlationId],
  )) as { id: string; event_type: string; published_at: Date | null }[];
  return rows.length > 0 && rows.every((r) => r.published_at !== null) ? rows : undefined;
});

function expectNoLeaks(out: string) {
  expect(out).not.toContain(AMOUNT);
  expect(out).not.toContain('"money"');
  expect(out).not.toContain('"amount"');
}

describe('log context of each role, on the real processes', () => {
  test('a reconciliation divergence is an error line with the wallet and the sign of the difference, no balances', async () => {
    const api: RoleProcess = await spawnRole('api', config, LOG('api-48-recon'));
    const w = await createTestWallet({ url: api.url } as RunningApp, { amount: '100.00' });
    // Corrupt the stored balance so the ledger no longer agrees with it (the reconciliation test does the same).
    await sql('update wallets set balance_cents = 9500 where id = ?', [w.walletId]);
    const res = await fetch(`${api.url}/wallets/${w.walletId}/reconciliation`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ consistent: false });
    await sql('update wallets set balance_cents = 10000 where id = ?', [w.walletId]);
    await api.stop('SIGTERM');

    const out = await api.stdout();
    expect(lines(out).find((l) => l.msg === 'reconciliation.divergence')).toMatchObject({
      level: 'error', walletId: w.walletId, consistent: false, differenceSign: 'negative', errorClass: 'permanent',
    });
    // The wallet id is removed first: its hex digits could spell an amount by chance.
    const withoutIds = out.split(w.walletId).join('');
    expect(withoutIds).not.toContain('9500');
    expect(withoutIds).not.toContain('10000');
    expect(withoutIds).not.toContain('100.00');
    expect(withoutIds).not.toContain('"storedBalance"');
  }, 60_000);

  test('an api request id is stamped on the outbox lines of the events the request wrote', async () => {
    const api: RoleProcess = await spawnRole('api', config, LOG('api-48-http'));
    const outbox: RoleProcess = await spawnRole('outbox', config, LOG('outbox-48-http', { OUTBOX_POLL_MS: '100' }));
    const w = await createTestWallet({ url: api.url } as RunningApp, { amount: '100.00' });
    const correlationId = `corr-48-${randomUUID()}`;
    const ext = randomUUID();
    const res = await fetch(`${api.url}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}`, 'x-correlation-id': correlationId },
      body: JSON.stringify(bet(w.walletId, w.playerId, ext)),
    });
    expect(res.status).toBe(200);
    const { transactionId } = (await res.json()) as { transactionId: string };

    const rows = await publishedFor(correlationId);
    await outbox.stop('SIGTERM');
    await api.stop('SIGTERM');

    const apiLines = lines(await api.stdout());
    expect(apiLines.find((l) => l.msg === 'wager.processed')).toMatchObject({
      correlationId, channel: 'http', kind: 'BET', status: 'PROCESSED', transactionId,
    });

    const published = lines(await outbox.stdout()).filter((l) => l.msg === 'outbox.published' && l.correlationId === correlationId);
    expect(published.map((l) => l.messageId).sort()).toEqual(rows.map((r) => r.id).sort());
    expect(published.map((l) => l.eventType).sort()).toEqual(rows.map((r) => r.event_type).sort());
    expectNoLeaks(await outbox.stdout());
  }, 60_000);

  test('a queue message is stamped on its consumer lines, its DLQ line and the outbox lines of its events', async () => {
    const queues = await createTestQueues(sqs);
    const consumer = await spawnRole('consumer', config, LOG('consumer-48', {
      SQS_QUEUE_NAME: queues.queueName, SQS_DLQ_NAME: queues.dlqName, SQS_MAX_ATTEMPTS: '5',
    }));
    const outbox = await spawnRole('outbox', config, LOG('outbox-48-sqs', { OUTBOX_POLL_MS: '100' }));
    const w = await createTestWallet(app, { amount: '100.00' });
    const envelopeId = `msg-48-${randomUUID()}`;
    const ext = randomUUID();
    const send = (body: string) => sqs.send(new SendMessageCommand({
      QueueUrl: queues.queueUrl, MessageBody: body, MessageGroupId: 'g-48', MessageDeduplicationId: randomUUID(),
    }));
    const valid = await send(JSON.stringify({
      messageId: envelopeId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
      data: { ...bet(w.walletId, w.playerId, ext), idempotencyKey: `provider-a:${ext}` },
    }));
    const malformed = await send('{ not json');

    const rows = await publishedFor(envelopeId);
    // The DLQ move is the last step for the malformed message: wait for it to leave the main queue.
    await eventually(async () => {
      const got = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queues.dlqUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 }));
      return (got.Messages ?? []).some((m: Message) => m.Body === '{ not json') ? true : undefined;
    });
    await consumer.stop('SIGTERM');
    await outbox.stop('SIGTERM');

    const consumerLines = lines(await consumer.stdout());
    expect(consumerLines.find((l) => l.msg === 'wager.processed')).toMatchObject({
      correlationId: envelopeId, messageId: valid.MessageId, channel: 'sqs', kind: 'BET', status: 'PROCESSED',
    });
    // A body that cannot be read has no envelope id: its lines fall back to the SQS message id.
    expect(consumerLines.find((l) => l.msg === 'sqs.dlq')).toMatchObject({
      level: 'error', errorClass: 'permanent', correlationId: malformed.MessageId, messageId: malformed.MessageId,
    });

    const published = lines(await outbox.stdout()).filter((l) => l.msg === 'outbox.published' && l.correlationId === envelopeId);
    expect(published.map((l) => l.messageId).sort()).toEqual(rows.map((r) => r.id).sort());
    expectNoLeaks(await consumer.stdout());
  }, 90_000);

  test('a reference attempt has its own correlation id and the ids of its transaction', async () => {
    const worker: RoleProcess = await spawnRole('pending-worker', config, LOG('pending-48', { PENDING_REFERENCE_POLL_MS: '100' }));
    const w = await createTestWallet(app, { amount: '100.00' });
    const betBody = bet(w.walletId, w.playerId, randomUUID());
    const refundBody = {
      ...betBody, externalTransactionId: randomUUID(), kind: 'REFUND', referenceExternalTransactionId: betBody.externalTransactionId,
    };
    const submit = (b: object) => fetch(`${app.url}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${randomUUID()}` },
      body: JSON.stringify(b),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, any> }));

    const early = await submit(refundBody);
    expect(early.json).toMatchObject({ status: 'PENDING_REFERENCE' });
    await submit(betBody);
    await eventually(async () => {
      const [row] = await sql('select status from wager_transactions where id = ?', [early.json.transactionId]);
      return row && row.status !== 'PENDING_REFERENCE' ? row : undefined;
    }, 20_000);

    await worker.stop('SIGTERM');
    const out = lines(await worker.stdout());
    const result = out.find((l) => l.msg === 'wager.processed' && l.transactionId === early.json.transactionId);
    expect(result).toMatchObject({
      channel: 'worker', kind: 'REFUND', walletId: w.walletId, providerId: 'provider-a',
    });
    expect(result?.correlationId).toMatch(UUID);
    expectNoLeaks(await worker.stdout());
  }, 90_000);
});
