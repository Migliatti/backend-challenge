import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQSClient } from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { OutboxPublisher, SqsEventSink } from '../../src/infrastructure/outbox/outbox.publisher';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createTestWallet, startApp, testConfig, type RunningApp, assertLedgerInvariant } from '../harness';

/**
 * README section 3 / ticket 13: temporary Postgres / SQS unavailability. The
 * containers of this compose project (COMPOSE_PROJECT_NAME, set by test-int.sh)
 * are stopped and restarted; afterAll always brings them back up.
 */
const config = { ...testConfig(), outboxPollMs: 0 };
const root = fileURLToPath(new URL('..', import.meta.url));
let app: RunningApp;

function compose(...args: string[]) {
  const r = Bun.spawnSync(['docker', 'compose', ...args], { cwd: root, stdout: 'ignore', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`docker compose ${args.join(' ')}: ${r.stderr.toString()}`);
}
const stop = (svc: string) => compose('stop', svc);
const start = (svc: string) => compose('up', '-d', '--wait', svc);

async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error('condition not met in time');
    await Bun.sleep(250);
  }
}

beforeAll(async () => {
  app = await startApp(config);
});
afterAll(async () => {
  start('postgres');
  start('localstack');
  await app?.close();
  await assertLedgerInvariant();
});

const ready = () => fetch(`${app.url}/health/ready`).then((r) => r.status);

describe('temporary infrastructure unavailability', () => {
  test('Postgres down: 503 TRANSIENT_FAILURE and not ready; after restart the same key is processed once', async () => {
    const w = await createTestWallet(app);
    const ext = randomUUID();
    const key = `provider-a:${ext}`;
    const submit = () =>
      fetch(`${app.url}/wagering/transactions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({
          providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
          roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '10.00', currency: 'BRL' },
        }),
      });

    stop('postgres');
    try {
      const res = await submit();
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
      expect(await res.json()).toMatchObject({ failureCode: 'TRANSIENT_FAILURE' });
      expect(await ready()).toBe(503);
    } finally {
      start('postgres');
    }

    // Ticket #24: the 503 persisted nothing for this key.
    const check = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
    try {
      expect(await check.em.getConnection().execute(
        'select 1 from wager_transactions where idempotency_key = ?', [key],
      )).toHaveLength(0);
    } finally {
      await check.close(true);
    }

    const ok = await eventually(async () => {
      const r = await submit();
      return r.status === 200 ? r.json() : undefined;
    });
    expect(ok).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' } });
    const replay = await (await submit()).json();
    expect(replay).toMatchObject({ status: 'PROCESSED', balance: { amount: '90.00' }, idempotentReplay: true });
    expect(await eventually(async () => ((await ready()) === 200 ? true : undefined))).toBe(true);
  }, 90_000);

  test('SQS down: outbox publish fails and retries; after restart it publishes', async () => {
    const orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
    const sqs = new SQSClient({
      region: config.awsRegion, endpoint: config.sqsEndpoint, maxAttempts: 1,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    try {
      const w = await createTestWallet(app);
      const ext = randomUUID();
      const res = await fetch(`${app.url}/wagering/transactions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': `provider-a:${ext}` },
        body: JSON.stringify({
          providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId: w.walletId,
          roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '1.00', currency: 'BRL' },
        }),
      });
      const { transactionId } = (await res.json()) as { transactionId: string };
      const pending = async () =>
        (await orm.em.getConnection().execute(
          'select attempts, published_at from outbox_messages where aggregate_id in (?, ?) order by published_at nulls first',
          [w.walletId, transactionId],
        ))[0]!;
      const publisher = new OutboxPublisher(orm, new SqsEventSink(sqs, config.sqsEventsQueueName), { batchSize: 10_000 });

      stop('localstack');
      try {
        expect(await ready()).toBe(503);
        await publisher.publishBatch(new Date(Date.now() + 3_600_000)); // make every row due
        const row = await pending();
        expect(row.published_at).toBeNull();
        expect(Number(row.attempts)).toBeGreaterThan(0);
      } finally {
        start('localstack');
      }

      await eventually(async () => {
        await publisher.publishBatch(new Date(Date.now() + 7_200_000));
        return (await pending()).published_at ? true : undefined;
      }, 60_000);
      expect(await eventually(async () => ((await ready()) === 200 ? true : undefined))).toBe(true);
    } finally {
      sqs.destroy();
      await orm.close(true);
    }
  }, 120_000);
});
