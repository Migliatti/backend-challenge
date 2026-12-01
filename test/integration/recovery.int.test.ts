import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import type { Role } from '../../src/config';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { WageringRepository } from '../../src/infrastructure/wagering/wagering.repository';
import { WagerTransactionConsumer } from '../../src/interface/wagering/wagering.consumer';
import { spawnRole, stopAll } from '../processes';
import { assertLedgerInvariant, createTestQueues, testConfig } from '../harness';

/**
 * Ticket 13: recovery after crashes. Real app processes are SIGKILLed mid-flight
 * and restarted; the system must converge with no duplicated effects and
 * `wallet.balance == ledger` for every wallet.
 */
const cfg = testConfig();
let orm: MikroORM;
let sqs: SQSClient;
let queueUrl: string;

/**
 * Boots a real process of `env.ROLE` (default api) through the shared multi-process
 * helper, waiting for ready. SQS consumption is off unless a test turns it on.
 */
function spawnApp(env: Record<string, string> = {}) {
  const { ROLE = 'api', ...rest } = env;
  return spawnRole(ROLE as Role, cfg, { SQS_CONSUMER_ENABLED: 'false', ...rest });
}

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(cfg.databaseUrl), connect: true });
  await orm.getMigrator().up();
  sqs = new SQSClient({
    region: cfg.awsRegion, endpoint: cfg.sqsEndpoint, credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const q = await createTestQueues(sqs);
  cfg.sqsQueueName = q.queueName;
  cfg.sqsDlqName = q.dlqName;
  queueUrl = q.queueUrl;
});

afterEach(async () => {
  await stopAll('SIGKILL');
});

afterAll(async () => {
  await orm?.close(true);
  sqs?.destroy();
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);

async function newWallet(url: string, amount = '100.00') {
  const playerId = randomUUID();
  const res = await fetch(`${url}/wallets`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount, currency: 'BRL' } }),
  });
  return { walletId: (await res.json()).id as string, playerId };
}

const betData = (w: { walletId: string; playerId: string }, amount: string, ext = randomUUID()) => ({
  providerId: 'provider-a', externalTransactionId: ext, idempotencyKey: `provider-a:${ext}`, playerId: w.playerId,
  walletId: w.walletId, roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' },
});

async function waitFor(cond: () => Promise<boolean>, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await cond()) return;
    await Bun.sleep(100);
  }
  throw new Error('condition not met in time');
}

async function walletState(walletId: string) {
  const [row] = await sql(
    `select w.balance_cents::text as balance,
            (select count(*)::int from wallet_ledger_entries where wallet_id = w.id and direction = 'DEBIT') as debits
       from wallets w where w.id = ?`,
    [walletId],
  );
  return row as { balance: string; debits: number };
}

describe('recovery', () => {
  test('worker killed after commit and before ack: redelivery to a restarted instance has no duplicated effect', async () => {
    const { url } = await spawnApp();
    const w = await newWallet(url);
    const msg = { messageId: `msg-${randomUUID()}`, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), data: betData(w, '10.00') };
    await sqs.send(new SendMessageCommand({
      QueueUrl: queueUrl, MessageBody: JSON.stringify(msg), MessageGroupId: w.walletId, MessageDeduplicationId: randomUUID(),
    }));

    // A worker that "dies" at the ack: the SQL transaction committed, DeleteMessage never happens.
    let crashedAtAck = false;
    const dying = {
      send: (cmd: unknown, opts?: unknown) => {
        if (cmd instanceof DeleteMessageCommand) {
          crashedAtAck = true;
          // The process is gone: SQS makes the message visible again once the lease expires.
          return sqs.send(new ChangeMessageVisibilityCommand({
            QueueUrl: cmd.input.QueueUrl, ReceiptHandle: cmd.input.ReceiptHandle, VisibilityTimeout: 0,
          })).then(() => { throw new Error('worker killed before ack'); });
        }
        return sqs.send(cmd as never, opts as never);
      },
    } as unknown as SQSClient;
    const doomed = new WagerTransactionConsumer(new WageringRepository(orm), dying, {
      queueName: cfg.sqsQueueName, dlqName: cfg.sqsDlqName, waitTimeSeconds: 1,
    });
    for (let i = 0; i < 15 && !crashedAtAck; i++) await doomed.pollOnce().catch(() => undefined);
    expect(crashedAtAck).toBe(true);
    expect(await walletState(w.walletId)).toEqual({ balance: '9000', debits: 1 });

    // A restarted consumer role picks up the redelivery.
    await spawnApp({ ROLE: 'consumer', SQS_CONSUMER_ENABLED: 'true' });
    // Prove the redelivery was actually consumed (acked → gone from our own queue), not just never seen.
    await waitFor(async () => {
      const a = (await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: queueUrl, AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }))).Attributes!;
      return a.ApproximateNumberOfMessages === '0' && a.ApproximateNumberOfMessagesNotVisible === '0';
    }, 20_000);
    expect(await walletState(w.walletId)).toEqual({ balance: '9000', debits: 1 });
    expect(await sql(`select 1 from wager_transactions where idempotency_key = ?`, [msg.data.idempotencyKey])).toHaveLength(1);
  }, 30_000);

  test('service SIGKILLed mid-flight and restarted: client retries converge to a consistent final state', async () => {
    const first = await spawnApp();
    const w = await newWallet(first.url);
    const bodies = Array.from({ length: 40 }, () => betData(w, '3.00'));
    const submit = (url: string, b: ReturnType<typeof betData>) =>
      fetch(`${url}/wagering/transactions`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': b.idempotencyKey },
        body: JSON.stringify(b),
      });

    const inFlight = bodies.map((b) => submit(first.url, b).then((r) => r.status, () => 'lost' as const));
    await Bun.sleep(40);
    await first.stop('SIGKILL');
    await Promise.all(inFlight);

    // Restart and let every client retry with the same idempotency key until it gets a definitive answer.
    const second = await spawnApp();
    const outs = await Promise.all(bodies.map(async (b) => {
      for (let i = 0; i < 50; i++) {
        const res = await submit(second.url, b);
        if (res.status !== 503) return { status: res.status, body: await res.json() };
        await Bun.sleep(100);
      }
      throw new Error('no definitive answer');
    }));

    const processed = outs.filter((o) => o.body.status === 'PROCESSED').length;
    expect(outs.every((o) => o.status === 200 || o.status === 422)).toBe(true);
    expect(processed).toBe(33); // floor(100 / 3): never overdrawn, nothing applied twice
    const [counts] = await sql(
      `select count(*)::int as n, count(distinct idempotency_key)::int as keys from wager_transactions where wallet_id = ? and kind = 'BET'`,
      [w.walletId],
    );
    expect(counts).toEqual({ n: 40, keys: 40 });
    expect(await walletState(w.walletId)).toEqual({ balance: '100', debits: 33 });
    const wallet = await (await fetch(`${second.url}/wallets/${w.walletId}`)).json();
    expect(wallet).toMatchObject({ balance: { amount: '1.00' }, version: 1 + processed });

    // Outbox rows written before the crash are published by the restarted outbox role.
    await spawnApp({ ROLE: 'outbox' });
    await waitFor(async () => {
      const [r] = await sql(
        `select count(*)::int as n from outbox_messages where aggregate_id = ? and published_at is null`, [w.walletId],
      );
      return r!.n === 0;
    });
    await assertLedgerInvariant();
  }, 30_000);
});
