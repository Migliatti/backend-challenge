import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand,
  SendMessageCommand, type SQSClient,
} from '@aws-sdk/client-sqs';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { WageringRepository } from '../../src/infrastructure/wagering/wagering.repository';
import { WagerTransactionConsumer } from '../../src/interface/wagering/wagering.consumer';
import { parseTransaction } from '../../src/interface/wagering/transaction-parser';
import { submissionTelemetry } from '../../src/infrastructure/wagering/submission-telemetry';
import type { SubmissionObserver } from '../../src/application/wagering/wager-submission';
import { assertLedgerInvariant, createTestWallet, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';

/**
 * Outcome contract of the submission path, one row per error class: the HTTP status and failureCode the
 * controller answers, and the SQS disposition the consumer chooses (ack / retry / dlq). Each class is driven
 * through both surfaces with the same preconditions, so a refactor of the submission path cannot change
 * what a provider or the queue sees without this test failing.
 */
const config = { ...testConfig(), outboxPollMs: 0 };
let app: RunningApp;
let orm: MikroORM;

/** Every telemetry call made since the last reset: what the logs are built from (messageId included). */
interface TelemetryCall { kind: 'resolved' | 'failed'; messageId?: string; correlationId?: string }
const telemetryCalls: TelemetryCall[] = [];
const original: SubmissionObserver = { resolved: submissionTelemetry.resolved, failed: submissionTelemetry.failed };

beforeAll(async () => {
  orm = await MikroORM.init({ ...ormConfig(config.databaseUrl), connect: true });
  await orm.getMigrator().up();
  app = await startApp(config);
  submissionTelemetry.resolved = (result, trace) => {
    telemetryCalls.push({ kind: 'resolved', messageId: trace.messageId, correlationId: trace.correlationId });
    original.resolved(result, trace);
  };
  submissionTelemetry.failed = (error, trace) => {
    telemetryCalls.push({ kind: 'failed', messageId: trace.messageId, correlationId: trace.correlationId });
    original.failed(error, trace);
  };
});
afterAll(async () => {
  submissionTelemetry.resolved = original.resolved;
  submissionTelemetry.failed = original.failed;
  await app?.close();
  await orm?.close(true);
  await assertLedgerInvariant();
});

const sql = (q: string, p: unknown[] = []) => orm.em.getConnection().execute(q, p);
const repo = () => new WageringRepository(orm, testConfig());

interface Payload {
  key: string;
  externalTransactionId: string;
  body: Record<string, unknown>;
}

function payload(w: { playerId: string; walletId: string }, amount = '10.00', walletId = w.walletId): Payload {
  const ext = randomUUID();
  return {
    key: `provider-a:${ext}`,
    externalTransactionId: ext,
    body: {
      providerId: 'provider-a', externalTransactionId: ext, playerId: w.playerId, walletId,
      roundId: 'r', gameId: 'g', kind: 'BET', money: { amount, currency: 'BRL' },
    },
  };
}

/** Installs a trigger that raises `errcode` for one wallet's rows in `table` (optionally only for `when`). */
async function breakWallet(w: TestWallet, table: string, errcode: string, when = 'true'): Promise<() => Promise<void>> {
  const fn = `probe_${table}_${errcode}_${w.walletId.replace(/-/g, '')}`;
  await sql(`create or replace function ${fn}() returns trigger language plpgsql as $$
    begin
      if new.wallet_id::text = '${w.walletId}' and (${when}) then
        raise exception 'probe failure' using errcode = '${errcode}';
      end if;
      return new;
    end $$`);
  await sql(`create trigger ${fn} before insert on ${table} for each row execute function ${fn}()`);
  return async () => {
    await sql(`drop trigger if exists ${fn} on ${table}`);
    await sql(`drop function if exists ${fn}()`);
  };
}

/** Puts a row for `p.key` in place without going through the use case (used for duplicate and in-flight). */
async function seedRow(w: TestWallet, p: Payload, over: { status: string; balanceCents: number | null; amount?: string }) {
  const tx = parseTransaction(p.key, p.body);
  await sql(
    `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
       player_id, round_id, game_id, kind, amount_cents, currency, status, processed_at, result_balance_cents, created_at)
     values (?, 'provider-a', ?, ?, ?, ?, ?, 'r', 'g', 'BET', ?, 'BRL', ?, ?, ?, now())`,
    [randomUUID(), p.externalTransactionId, p.key, tx.payloadHash, w.walletId, w.playerId,
      Math.round(Number(over.amount ?? '10') * 100), over.status,
      over.status === 'PENDING' ? null : new Date(), over.balanceCents],
  );
}

type Surface = 'http' | 'sqs';
interface Observed {
  status?: number;
  failureCode: string | null;
  idempotentReplay?: boolean;
  retryAfter?: string | null;
  sqs?: 'ack' | 'retry' | 'dlq';
  persisted: string | null;
}

async function viaHttp(p: Payload, headers: Record<string, string> = { 'idempotency-key': p.key }) {
  const res = await fetch(`${app.url}/wagering/transactions`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(p.body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return {
    status: res.status,
    failureCode: (json.failureCode as string | undefined) ?? null,
    idempotentReplay: json.idempotentReplay as boolean | undefined,
    retryAfter: res.headers.get('retry-after'),
  };
}

/** Feeds one SQS message to a consumer over a recording fake client; returns the disposition it chose. */
async function viaSqs(body: string, transportId: string): Promise<'ack' | 'retry' | 'dlq'> {
  const commands: string[] = [];
  let delivered = false;
  const fake = {
    send: async (cmd: unknown) => {
      if (cmd instanceof GetQueueUrlCommand) return { QueueUrl: `https://sqs/${(cmd.input as { QueueName: string }).QueueName}` };
      if (cmd instanceof ReceiveMessageCommand) {
        if (delivered) return { Messages: [] };
        delivered = true;
        return { Messages: [{ MessageId: transportId, ReceiptHandle: 'rh', Body: body, Attributes: { ApproximateReceiveCount: '1' } }] };
      }
      if (cmd instanceof SendMessageCommand) commands.push('dlq');
      else if (cmd instanceof DeleteMessageCommand) commands.push('delete');
      else if (cmd instanceof ChangeMessageVisibilityCommand) commands.push('retry');
      return {};
    },
  } as unknown as SQSClient;
  const consumer = new WagerTransactionConsumer(repo(), fake, { queueName: 'q', dlqName: 'dlq', waitTimeSeconds: 0 });
  await consumer.pollOnce();
  if (commands.includes('retry')) return 'retry';
  if (commands.includes('dlq')) return 'dlq';
  return 'ack';
}

function envelope(p: Payload, messageId: string): string {
  return JSON.stringify({
    messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(),
    data: { ...p.body, idempotencyKey: p.key },
  });
}

const persistedStatus = async (key: string) => {
  const rows = await sql('select status from wager_transactions where idempotency_key = ?', [key]);
  return rows.length ? String(rows[0]!.status) : null;
};

interface ProbeOptions {
  amount?: string;
  walletId?: string;
  /** Headers for the HTTP request; the Idempotency-Key defaults to the payload's key. */
  httpHeaders?: Record<string, string>;
  /** Body of the SQS message; defaults to the valid envelope of the payload. */
  sqsBody?: (p: Payload) => string;
}

/** Runs one error class through both surfaces, each with its own wallet and key, and returns what each saw. */
async function probe(
  arrange: (w: TestWallet, p: Payload) => Promise<() => Promise<void>>,
  opts: ProbeOptions = {},
): Promise<{ http: Observed; sqs: Observed; log: SqsLog }> {
  const seen: Partial<Record<Surface, Observed>> = {};
  let log: SqsLog = { transportId: '', envelopeId: '', calls: [] };
  for (const surface of ['http', 'sqs'] as const) {
    const w = await createTestWallet(app, { amount: opts.amount ?? '100.00' });
    const p = payload(w, '10.00', opts.walletId ?? w.walletId);
    const undo = await arrange(w, p);
    try {
      if (surface === 'http') {
        const r = await viaHttp(p, opts.httpHeaders ?? { 'idempotency-key': p.key });
        seen.http = {
          status: r.status, failureCode: r.failureCode, idempotentReplay: r.idempotentReplay,
          retryAfter: r.retryAfter, persisted: await persistedStatus(p.key),
        };
      } else {
        const transportId = `sqs-${randomUUID()}`;
        const envelopeId = `msg-${randomUUID()}`;
        const from = telemetryCalls.length;
        const sqs = await viaSqs(opts.sqsBody?.(p) ?? envelope(p, envelopeId), transportId);
        seen.sqs = { failureCode: null, sqs, persisted: await persistedStatus(p.key) };
        log = { transportId, envelopeId, calls: telemetryCalls.slice(from) };
      }
    } finally {
      await undo();
    }
  }
  return { http: seen.http!, sqs: seen.sqs!, log };
}

/** The SQS run of one class: the ids it was delivered and enveloped under, and the telemetry it produced. */
interface SqsLog { transportId: string; envelopeId: string; calls: TelemetryCall[] }

const noop = async () => async () => undefined;

describe('submission outcomes per error class (HTTP status and SQS disposition)', () => {
  test('the table matches the contract on both surfaces', async () => {
    const table: Record<string, { http: Observed; sqs: Observed }> = {};
    const logs: Record<string, SqsLog> = {};
    const record = async (name: string, arrange: Parameters<typeof probe>[0], opts?: ProbeOptions) => {
      const { log, ...both } = await probe(arrange, opts);
      table[name] = both;
      logs[name] = log;
    };

    await record('processed', noop);

    await record('duplicate', async (_w, p) => {
      await repo().submitTransaction(parseTransaction(p.key, p.body), new Date());
      return async () => undefined;
    });

    await record('conflict', async (_w, p) => {
      await repo().submitTransaction(parseTransaction(p.key, p.body), new Date());
      // Same key, different stored payload: the replay conflicts.
      await sql('update wager_transactions set payload_hash = ? where idempotency_key = ?', ['sha256:other', p.key]);
      return async () => undefined;
    });

    await record('rejected', noop, { amount: '1.00' });

    await record('rejected-wallet-not-found', noop, { walletId: randomUUID() });

    await record('in-flight', async (w, p) => {
      await seedRow(w, p, { status: 'PENDING', balanceCents: null });
      return async () => undefined;
    });

    await record('transient', async (w) => breakWallet(w, 'wallet_ledger_entries', '40001'));

    await record('permanent-recorded', async (w) => breakWallet(w, 'wallet_ledger_entries', 'P0001'));

    await record('permanent-unrecorded', async (w) => {
      const undoLedger = await breakWallet(w, 'wallet_ledger_entries', 'P0001');
      const undoFailed = await breakWallet(w, 'wager_transactions', 'P0001', "new.status = 'FAILED'");
      return async () => { await undoFailed(); await undoLedger(); };
    }, {});

    await record('invalid', noop, {
      httpHeaders: {},
      sqsBody: () => JSON.stringify({ messageId: `m-${randomUUID()}`, type: 'Other', occurredAt: new Date().toISOString() }),
    });

    const observed = JSON.parse(JSON.stringify(table));
    if (process.env.PROBE_PRINT) console.log(JSON.stringify(observed, null, 2));
    expect(observed).toEqual(EXPECTED);

    // The SQS path logs a failure under the queue's message id (joins sqs.retry / sqs.dlq) and a success under
    // the envelope id (joins the wager.processed line of base).
    expect(logs.transient!.calls.some((c) => c.kind === 'failed')).toBe(true);
    for (const [name, log] of Object.entries(logs)) {
      for (const call of log.calls) {
        const want = call.kind === 'failed' ? log.transportId : log.envelopeId;
        expect({ name, kind: call.kind, messageId: call.messageId }).toEqual({ name, kind: call.kind, messageId: want });
        // Base logged an SQS failure with the MessageId only, no correlationId.
        if (call.kind === 'failed') expect({ name, correlationId: call.correlationId }).toEqual({ name, correlationId: undefined });
      }
    }
  });
});

/** The contract. HTTP: status, failureCode, idempotentReplay, Retry-After; SQS: disposition. */
const EXPECTED = {
  processed: {
    http: { status: 200, failureCode: null, idempotentReplay: false, retryAfter: null, persisted: 'PROCESSED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'PROCESSED' },
  },
  duplicate: {
    http: { status: 200, failureCode: null, idempotentReplay: true, retryAfter: null, persisted: 'PROCESSED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'PROCESSED' },
  },
  conflict: {
    http: { status: 409, failureCode: 'IDEMPOTENCY_CONFLICT', retryAfter: null, persisted: 'PROCESSED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'PROCESSED' },
  },
  rejected: {
    http: { status: 422, failureCode: 'INSUFFICIENT_FUNDS', idempotentReplay: false, retryAfter: null, persisted: 'REJECTED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'REJECTED' },
  },
  'rejected-wallet-not-found': {
    http: { status: 422, failureCode: 'WALLET_NOT_FOUND', idempotentReplay: false, retryAfter: null, persisted: 'REJECTED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'REJECTED' },
  },
  'in-flight': {
    http: { status: 503, failureCode: 'TEMPORARILY_UNAVAILABLE', retryAfter: '1', persisted: 'PENDING' },
    sqs: { failureCode: null, sqs: 'retry', persisted: 'PENDING' },
  },
  transient: {
    http: { status: 503, failureCode: 'TEMPORARILY_UNAVAILABLE', retryAfter: '1', persisted: null },
    sqs: { failureCode: null, sqs: 'retry', persisted: null },
  },
  'permanent-recorded': {
    http: { status: 500, failureCode: 'PERMANENT_PROCESSING_ERROR', idempotentReplay: false, retryAfter: null, persisted: 'FAILED' },
    sqs: { failureCode: null, sqs: 'ack', persisted: 'FAILED' },
  },
  'permanent-unrecorded': {
    http: { status: 500, failureCode: 'PERMANENT_PROCESSING_ERROR', retryAfter: null, persisted: null },
    sqs: { failureCode: null, sqs: 'retry', persisted: null },
  },
  invalid: {
    http: { status: 400, failureCode: 'VALIDATION_ERROR', retryAfter: null, persisted: null },
    sqs: { failureCode: null, sqs: 'dlq', persisted: null },
  },
};
