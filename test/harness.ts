import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { CreateQueueCommand, GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { createApp } from '../src/app.factory';
import { loadConfig, type AppConfig } from '../src/config';
import { ensureInfra } from './infra';

/**
 * Integration harness: talks to the real Postgres and LocalStack started by
 * `bun run test:int` (docker compose). Connection details come from the same
 * env vars as the app (see .env.example), so ports are configurable.
 *
 * Rule: integration tests never assume a clean database (the ledger is
 * append-only and cannot be truncated). Create your own rows with unique IDs
 * (e.g. `createTestWallet`) and filter every assertion by those IDs.
 */
export function testConfig(env: Record<string, string> = {}): AppConfig {
  return { ...loadConfig({ ...process.env, ...env }), readyTimeoutMs: 1500 };
}

// Fail fast with a clear hint when containers are not running.
await ensureInfra(testConfig());

export interface TestQueues {
  queueName: string;
  dlqName: string;
  queueUrl: string;
  dlqUrl: string;
}

/**
 * Creates a FIFO queue + DLQ unique to the calling test file. Tests that consume
 * from SQS must not share the default queue: LocalStack keeps a killed client's
 * long-poll open server-side, and it silently swallows the next message sent to
 * that queue (it stays in flight for the visibility timeout).
 */
export async function createTestQueues(sqs: SQSClient): Promise<TestQueues> {
  const id = randomUUID().slice(0, 8);
  const dlqName = `test-${id}-dlq.fifo`;
  const queueName = `test-${id}.fifo`;
  const fifo = { FifoQueue: 'true', ContentBasedDeduplication: 'false' };
  const dlqUrl = (await sqs.send(new CreateQueueCommand({ QueueName: dlqName, Attributes: fifo }))).QueueUrl!;
  const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] })))
    .Attributes!.QueueArn!;
  const queueUrl = (await sqs.send(new CreateQueueCommand({
    QueueName: queueName,
    Attributes: {
      ...fifo, VisibilityTimeout: '30',
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: '5' }),
    },
  }))).QueueUrl!;
  return { queueName, dlqName, queueUrl, dlqUrl };
}

export interface RunningApp {
  url: string;
  close(): Promise<void>;
}

export async function startApp(config: AppConfig): Promise<RunningApp> {
  const app: INestApplication = await createApp(config, { logger: false });
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  return { url: url.replace('[::1]', '127.0.0.1'), close: () => app.close() };
}

/** Scrapes GET /metrics (Prometheus text) into `name{labels}` -> value. */
export async function scrapeMetrics(app: RunningApp): Promise<Map<string, number>> {
  const text = await (await fetch(`${app.url}/metrics`)).text();
  const samples = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const at = line.lastIndexOf(' ');
    samples.set(line.slice(0, at), Number(line.slice(at + 1)));
  }
  return samples;
}

export interface TestWallet {
  walletId: string;
  playerId: string;
  currency: string;
}

/** Creates a wallet through the API for a fresh, unique playerId. */
export async function createTestWallet(
  app: RunningApp,
  opts: { amount?: string; currency?: string; playerId?: string } = {},
): Promise<TestWallet> {
  const playerId = opts.playerId ?? randomUUID();
  const currency = opts.currency ?? 'BRL';
  const res = await fetch(`${app.url}/wallets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ playerId, initialBalance: { amount: opts.amount ?? '100.00', currency } }),
  });
  if (res.status !== 201) throw new Error(`createTestWallet failed: ${res.status} ${await res.text()}`);
  const { id } = (await res.json()) as { id: string };
  return { walletId: id, playerId, currency };
}

/** Returns a URL for the same server with a different database name. */
export function withDatabase(databaseUrl: string, name: string): string {
  const u = new URL(databaseUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

/**
 * Ticket 13: global invariant `wallet.balance == balance rebuilt from the ledger`
 * over every wallet in the database. Call from each integration file's afterAll.
 */
export async function assertLedgerInvariant(databaseUrl = testConfig().databaseUrl): Promise<void> {
  const { MikroORM } = await import('@mikro-orm/postgresql');
  const { ormConfig } = await import('../src/infrastructure/database/mikro-orm.config');
  const orm = await MikroORM.init({ ...ormConfig(databaseUrl), connect: true });
  try {
    const drift = await orm.em.getConnection().execute(
      `select w.id, w.balance_cents::text as balance,
              coalesce(sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end), 0)::text as ledger
         from wallets w left join wallet_ledger_entries l on l.wallet_id = w.id
        group by w.id, w.balance_cents
       having w.balance_cents <> coalesce(sum(case l.direction when 'CREDIT' then l.amount_cents else -l.amount_cents end), 0)`,
    );
    if (drift.length) throw new Error(`balance != ledger for ${drift.length} wallet(s): ${JSON.stringify(drift.slice(0, 5))}`);
  } finally {
    await orm.close(true);
  }
}
