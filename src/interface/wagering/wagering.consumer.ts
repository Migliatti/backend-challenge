import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand,
  SendMessageCommand, type Message, type SQSClient,
} from '@aws-sdk/client-sqs';
import { FailureCode, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { InboxReceipt } from '../../application/wagering/wager-submission';
import { parseTransaction } from './wagering.controller';
import { log } from '../../infrastructure/observability/logger';
import { metrics } from '../../infrastructure/observability/metrics';
import type { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { submissionTelemetry } from '../../infrastructure/wagering/submission-telemetry';

export const CONSUMER_NAME = 'wager-transactions';

export interface ConsumerOptions {
  queueName: string;
  dlqName: string;
  waitTimeSeconds?: number;
  /** Receives allowed before a transiently failing message is moved to the DLQ. */
  maxAttempts?: number;
  /** Retry delay = backoffBaseMs * 2^(attempt-1), capped at 15 min (SQS limit). */
  backoffBaseMs?: number;
}

type Disposition = 'ack' | 'retry' | 'dlq';

/**
 * Business/terminal outcomes are acked; invalid payloads go to the DLQ (permanent).
 * Transient and unclassified errors are retried up to `maxAttempts`, then DLQ'd.
 * A FAILED record is a result, not an error, so a PermanentFailure thrown by the use case is one that could
 * not be recorded: the message stays in the queue and is retried.
 */
export function dispositionFor(err: unknown): Disposition {
  if (err instanceof SyntaxError) return 'dlq'; // malformed JSON never becomes valid
  if (!(err instanceof WageringError)) return 'retry';
  switch (err.outcome) {
    case OutcomeClass.TransientFailure: return 'retry';
    case OutcomeClass.PermanentFailure: return 'retry';
    case OutcomeClass.NotFound:
    case OutcomeClass.IdempotencyConflict:
    case OutcomeClass.BusinessRejection: return 'ack'; // persisted as REJECTED, or replayed
    default: return 'dlq';
  }
}

/**
 * Consumes `WagerTransactionRequested` messages through the same use case as
 * HTTP (`parseTransaction` + `WageringRepository.submitTransaction`). The inbox row is
 * written inside that SQL transaction; the message is deleted only after commit.
 * The adapter maps the outcome to a queue disposition; the use case records the submission's outcome.
 */
export class WagerTransactionConsumer {
  private readonly waitTimeSeconds: number;
  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;
  private urls?: Promise<{ queue: string; dlq: string }>;
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly repo: Pick<WageringRepository, 'submitTransaction'>,
    private readonly sqs: SQSClient,
    private readonly opts: ConsumerOptions,
  ) {
    this.waitTimeSeconds = opts.waitTimeSeconds ?? 20;
    this.maxAttempts = opts.maxAttempts ?? 5;
    this.backoffBaseMs = opts.backoffBaseMs ?? 1000;
  }

  /** One receive + process cycle. */
  pollOnce(): Promise<void> {
    const run = this.cycle();
    this.inFlight.add(run);
    run.finally(() => this.inFlight.delete(run)).catch(() => undefined);
    return run;
  }

  /** Finishes the message being processed; unstarted ones get their visibility back. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort(); // cut a pending long-poll short; nothing received yet is lost
    await Promise.allSettled([...this.inFlight]);
  }

  private queueUrls() {
    const get = (name: string) =>
      this.sqs.send(new GetQueueUrlCommand({ QueueName: name })).then((r) => r.QueueUrl!);
    this.urls ??= Promise.all([get(this.opts.queueName), get(this.opts.dlqName)])
      .then(([queue, dlq]) => ({ queue, dlq }))
      .catch((e) => { this.urls = undefined; throw e; });
    return this.urls;
  }

  /** Parses and submits one message; returns the disposition its outcome calls for. */
  private async submit(m: Message): Promise<Disposition> {
    let parsed: { tx: WagerTransaction; inbox: InboxReceipt };
    try {
      parsed = parseMessage(m.Body);
    } catch (err) {
      submissionTelemetry.failed(err, { messageId: m.MessageId });
      return dispositionFor(err);
    }
    try {
      await this.repo.submitTransaction(parsed.tx, new Date(), parsed.inbox);
      return 'ack';
    } catch (err) {
      return dispositionFor(err);
    }
  }

  private async cycle(): Promise<void> {
    if (this.stopped) return;
    const { queue, dlq } = await this.queueUrls();
    const out = await this.sqs.send(new ReceiveMessageCommand({
      QueueUrl: queue, MaxNumberOfMessages: 10, WaitTimeSeconds: this.waitTimeSeconds,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
    }), { abortSignal: this.abort.signal }).catch((e) => {
      if (this.stopped) return { Messages: [] };
      throw e;
    });
    for (const m of out.Messages ?? []) {
      if (this.stopped) {
        await this.sqs.send(new ChangeMessageVisibilityCommand({
          QueueUrl: queue, ReceiptHandle: m.ReceiptHandle!, VisibilityTimeout: 0,
        }));
        continue;
      }
      await this.handle(m, queue, dlq);
    }
  }

  private async handle(m: Message, queue: string, dlq: string): Promise<void> {
    let disposition = await this.submit(m);

    const attempt = Number(m.Attributes?.ApproximateReceiveCount ?? 1);
    if (disposition === 'retry' && attempt >= this.maxAttempts) disposition = 'dlq';

    if (disposition !== 'ack') {
      metrics.inc(disposition === 'retry' ? 'sqs_retries_total' : 'sqs_dlq_total');
      log('warn', `sqs.${disposition}`, { messageId: m.MessageId, disposition, attempt });
    }
    if (disposition === 'retry') {
      const delay = Math.min(this.backoffBaseMs * 2 ** (attempt - 1), 900_000);
      await this.sqs.send(new ChangeMessageVisibilityCommand({
        QueueUrl: queue, ReceiptHandle: m.ReceiptHandle!, VisibilityTimeout: Math.ceil(delay / 1000),
      }));
      return;
    }
    if (disposition === 'dlq') {
      await this.sqs.send(new SendMessageCommand({
        QueueUrl: dlq, MessageBody: m.Body ?? '',
        MessageGroupId: m.Attributes?.MessageGroupId ?? 'dlq', MessageDeduplicationId: m.MessageId!,
      }));
    }
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: queue, ReceiptHandle: m.ReceiptHandle! }));
  }
}

/** The transaction and inbox key of a message; throws for an envelope or payload that is not valid. */
function parseMessage(body: string | undefined): { tx: WagerTransaction; inbox: InboxReceipt } {
  const envelope = parseEnvelope(body);
  const key = envelope.data?.idempotencyKey;
  const tx = parseTransaction(typeof key === 'string' ? key : undefined, envelope.data);
  return { tx, inbox: { consumerName: CONSUMER_NAME, messageId: envelope.messageId } };
}

interface Envelope {
  messageId: string;
  type: 'WagerTransactionRequested';
  occurredAt: string;
  data?: Record<string, unknown>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** README section 10 envelope; anything else is a permanent VALIDATION_ERROR (DLQ). */
export function parseEnvelope(body: string | undefined): Envelope {
  const e = JSON.parse(body ?? '') as Partial<Record<keyof Envelope, unknown>> | null;
  const invalid = (msg: string) => new WageringError(FailureCode.ValidationError, msg);
  if (typeof e !== 'object' || e === null) throw invalid('envelope must be an object');
  if (typeof e.messageId !== 'string' || !e.messageId) throw invalid('messageId is required');
  if (e.type !== 'WagerTransactionRequested') throw invalid('type must be WagerTransactionRequested');
  if (typeof e.occurredAt !== 'string' || !ISO_DATE.test(e.occurredAt) || Number.isNaN(Date.parse(e.occurredAt)))
    throw invalid('occurredAt must be an ISO-8601 date');
  return e as Envelope;
}
