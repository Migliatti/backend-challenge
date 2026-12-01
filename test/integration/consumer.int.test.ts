import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient,
} from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { WageringRepository } from '../../src/infrastructure/wagering/wagering.repository';
import { WagerTransactionConsumer } from '../../src/interface/wagering/wagering.consumer';
import { FailureCode, WageringError } from '../../src/domain/wagering/failure-code';
import {
  createTestQueues, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet, assertLedgerInvariant,
} from '../harness';

const config = { ...testConfig(), outboxPollMs: 0 };
let DLQ: string;
let app: RunningApp;
let orm: MikroORM;
let sqs: SQSClient;
let queueUrl: string;
let dlqUrl: string;

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(config);
  sqs = new SQSClient({
    region: config.awsRegion, endpoint: config.sqsEndpoint,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const q = await createTestQueues(sqs);
  config.sqsQueueName = q.queueName;
  DLQ = q.dlqName;
  queueUrl = q.queueUrl;
  dlqUrl = q.dlqUrl;
});
afterAll(async () => {
  await app?.close();
  await orm?.close(true);
  sqs?.destroy();
  await assertLedgerInvariant();
});

type Submitter = Pick<WageringRepository, 'submitTransaction'>;
const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);
const repo = () => new WageringRepository(orm, testConfig());

function message(w: TestWallet, over: Record<string, unknown> = {}) {
  const ext = randomUUID();
  return {
    messageId: `msg-${randomUUID()}`, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
    data: {
      providerId: 'provider-a', externalTransactionId: ext, idempotencyKey: `provider-a:${ext}`,
      playerId: w.playerId, walletId: w.walletId, roundId: 'r', gameId: 'g', kind: 'BET',
      money: { amount: '10.00', currency: 'BRL' }, ...over,
    },
  };
}

async function send(body: unknown, group: string) {
  await sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl, MessageBody: JSON.stringify(body),
    MessageGroupId: group, MessageDeduplicationId: randomUUID(),
  }));
}

async function drain(c: WagerTransactionConsumer, done: () => Promise<boolean>, max = 15) {
  for (let i = 0; i < max && !(await done()); i++) await c.pollOnce();
}

const balance = async (walletId: string) =>
  String((await sql(`select balance_cents from wallets where id = ?`, [walletId]))[0]!.balance_cents);
const debits = async (walletId: string) =>
  Number((await sql(
    `select count(*)::int as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`, [walletId],
  ))[0]!.n);
const inboxRows = (messageId: string) => sql(`select * from inbox_messages where message_id = ?`, [messageId]);
const inboxed = (messageId: string) => async () => (await inboxRows(messageId)).length > 0;

async function takeFromDlq(messageId: string): Promise<string[]> {
  const found: string[] = [];
  for (let i = 0; i < 4 && found.length === 0; i++) {
    const out = await sqs.send(new ReceiveMessageCommand({ QueueUrl: dlqUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1 }));
    for (const m of out.Messages ?? []) {
      if (!m.Body!.includes(messageId)) continue;
      found.push(m.Body!);
      await sqs.send(new DeleteMessageCommand({ QueueUrl: dlqUrl, ReceiptHandle: m.ReceiptHandle! }));
    }
  }
  return found;
}

const consumer = (r: Submitter = repo(), opts = {}) =>
  new WagerTransactionConsumer(r, sqs, { queueName: config.sqsQueueName, dlqName: DLQ, waitTimeSeconds: 1, ...opts });

describe('SQS consumer with inbox', () => {
  test('applies a BET through the shared use case and records the inbox row', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    await send(msg, w.walletId);
    await drain(consumer(), inboxed(msg.messageId));
    expect(await balance(w.walletId)).toBe('9000');
    const [row] = await inboxRows(msg.messageId);
    expect(row!.consumer_name).toBe('wager-transactions');
    expect(row!.processed_at).not.toBeNull();
  });

  test('redelivery of the same messageId does not duplicate effects', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    const c = consumer();
    await send(msg, w.walletId);
    await drain(c, inboxed(msg.messageId));
    await send(msg, w.walletId); // same body, new SQS dedup id: a redelivery
    await c.pollOnce();
    await c.pollOnce();
    expect(await debits(w.walletId)).toBe(1);
    expect(await balance(w.walletId)).toBe('9000');
    expect(await inboxRows(msg.messageId)).toHaveLength(1);
  });

  test('business rejection is terminal and acked (not sent to the DLQ)', async () => {
    const w = await createTestWallet(app, { amount: '1.00' });
    const msg = message(w);
    await send(msg, w.walletId);
    await drain(consumer(), inboxed(msg.messageId));
    const [tx] = await sql(`select status, failure_code from wager_transactions where idempotency_key = ?`, [
      msg.data.idempotencyKey,
    ]);
    expect(tx!.status).toBe('REJECTED');
    expect(tx!.failure_code).toBe(FailureCode.InsufficientFunds);
    expect(await takeFromDlq(msg.messageId)).toEqual([]);
  });

  test('transient failure is retried and then succeeds', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    let calls = 0;
    const real = repo();
    const flaky: Submitter = {
      submitTransaction: async (tx, now, inbox) => {
        if (tx.idempotencyKey === msg.data.idempotencyKey && calls++ < 2) throw new WageringError(FailureCode.TemporarilyUnavailable, 'db hiccup');
        return real.submitTransaction(tx, now, inbox);
      },
    };
    await send(msg, w.walletId);
    await drain(consumer(flaky, { backoffBaseMs: 0 }), inboxed(msg.messageId), 30);
    expect(calls).toBe(3);
    expect(await balance(w.walletId)).toBe('9000');
  });

  test('transient failures beyond the attempt limit go to the DLQ', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    const down: Submitter = {
      submitTransaction: async (tx, now, inbox) => {
        if (tx.idempotencyKey === msg.data.idempotencyKey) throw new WageringError(FailureCode.TemporarilyUnavailable, 'db down');
        return repo().submitTransaction(tx, now, inbox);
      },
    };
    await send(msg, w.walletId);
    const c = consumer(down, { backoffBaseMs: 0, maxAttempts: 2 });
    for (let i = 0; i < 6; i++) await c.pollOnce();
    expect(await takeFromDlq(msg.messageId)).toHaveLength(1);
    expect(await inboxRows(msg.messageId)).toHaveLength(0);
  });

  test('permanent failure (invalid payload) goes to the DLQ without effects', async () => {
    const w = await createTestWallet(app);
    const msg = message(w, { money: { amount: 'abc', currency: 'BRL' } });
    await send(msg, w.walletId);
    const c = consumer();
    for (let i = 0; i < 3; i++) await c.pollOnce();
    expect(await takeFromDlq(msg.messageId)).toHaveLength(1);
    expect(await balance(w.walletId)).toBe('10000');
  });

  test('envelope with wrong type or non-ISO occurredAt goes to the DLQ without effects', async () => {
    const w = await createTestWallet(app);
    const token = `bad-envelope-${randomUUID()}`;
    const badType = { ...message(w), messageId: `${token}-type`, type: 'SomethingElse' };
    const badDate = { ...message(w), messageId: `${token}-date`, occurredAt: 'yesterday' };
    await send(badType, w.walletId);
    await send(badDate, w.walletId);
    const c = consumer();
    for (let i = 0; i < 3; i++) await c.pollOnce();
    expect(await takeFromDlq(token)).toHaveLength(2);
    expect(await balance(w.walletId)).toBe('10000');
  }, 20_000);

  test('unclassified errors are retried (not dead-lettered on first receive) and then succeed', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    let calls = 0;
    const real = repo();
    const weird: Submitter = {
      submitTransaction: async (tx, now, inbox) => {
        if (tx.idempotencyKey === msg.data.idempotencyKey && calls++ < 1) throw new Error('something unexpected');
        return real.submitTransaction(tx, now, inbox);
      },
    };
    await send(msg, w.walletId);
    await drain(consumer(weird, { backoffBaseMs: 0 }), inboxed(msg.messageId), 30);
    expect(calls).toBe(2);
    expect(await balance(w.walletId)).toBe('9000');
    expect(await takeFromDlq(msg.messageId)).toEqual([]);
  });

  test('unclassified errors beyond the attempt limit go to the DLQ', async () => {
    const w = await createTestWallet(app);
    const msg = message(w);
    const broken: Submitter = {
      submitTransaction: async (tx, now, inbox) => {
        if (tx.idempotencyKey === msg.data.idempotencyKey) throw new Error('still unexpected');
        return repo().submitTransaction(tx, now, inbox);
      },
    };
    await send(msg, w.walletId);
    const c = consumer(broken, { backoffBaseMs: 0, maxAttempts: 2 });
    for (let i = 0; i < 6; i++) await c.pollOnce();
    expect(await takeFromDlq(msg.messageId)).toHaveLength(1);
  });

  test('stop() finishes the in-flight message and releases unstarted ones', async () => {
    const w = await createTestWallet(app);
    const a = message(w);
    const b = message(w);
    const real = repo();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    const slow: Submitter = {
      submitTransaction: async (tx, now, inbox) => {
        if (![a, b].some((m) => m.data.idempotencyKey === tx.idempotencyKey)) return real.submitTransaction(tx, now, inbox);
        started++; await gate; return real.submitTransaction(tx, now, inbox); },
    };
    await send(a, randomUUID());
    await send(b, randomUUID());
    const c = consumer(slow);
    let poll: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < 10 && started === 0; i++) {
      poll = c.pollOnce();
      await Promise.race([poll, new Promise((r) => setTimeout(r, 1500))]);
    }
    expect(started).toBe(1);
    const stopping = c.stop();
    release();
    await Promise.all([stopping, poll]);
    const done = [(await inboxRows(a.messageId)).length, (await inboxRows(b.messageId)).length];
    expect(done[0]! + done[1]!).toBeGreaterThanOrEqual(1);
    for (const m of [a, b]) await drain(consumer(), inboxed(m.messageId));
    expect(await debits(w.walletId)).toBe(2);
  });
});
