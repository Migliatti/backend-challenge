import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand,
  SendMessageCommand, type Message, type SQSClient,
} from '@aws-sdk/client-sqs';
import { FailureCode, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import type { InboxReceipt } from '../../application/wagering/wager-submission';
import { parseTransaction } from './wagering.parse';
import { log } from '../../infrastructure/observability/logger';
import { metrics } from '../../infrastructure/observability/metrics';
import { correlationIdFrom, runWithLogContext, setLogContext } from '../../infrastructure/observability/correlation';
import { levelFor, type ErrorClass } from '../../infrastructure/observability/error-class';
import type { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { failureCodeOf, recordError } from '../../infrastructure/wagering/wagering.outcome';

export const CONSUMER_NAME = 'wager-transactions';

/** Why a queue message is retried or moved to the DLQ: its body is not JSON, or the failure code of the error. */
export type DeliveryReason = 'MALFORMED_JSON' | FailureCode;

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
 */
export function dispositionFor(err: unknown): Disposition {
  if (err instanceof SyntaxError) return 'dlq'; // malformed JSON never becomes valid
  if (!(err instanceof WageringError)) return 'retry';
  switch (err.outcome) {
    case OutcomeClass.TransientFailure: return 'retry';
    case OutcomeClass.NotFound:
    case OutcomeClass.IdempotencyConflict:
    case OutcomeClass.BusinessRejection:
    case OutcomeClass.PermanentFailure: return 'ack'; // persisted as REJECTED/FAILED
    default: return 'dlq';
  }
}

/**
 * Consumes `WagerTransactionRequested` messages through the same use case as
 * HTTP (`parseTransaction` + `WageringRepository.submitTransaction`). The inbox row is
 * written inside that SQL transaction; the message is deleted only after commit.
 * The adapter maps the outcome to a queue disposition; the submission's metrics and log come from the
 * use case's observer, and a message that fails to parse is recorded here.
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
      // Each queue message is its own unit of work: its lines carry its correlation id and SQS message id.
      await runWithLogContext(
        { correlationId: correlationOf(m), messageId: m.MessageId },
        () => this.handle(m, queue, dlq),
      );
    }
  }

  /** Parses and submits one message. Resolves to the error it ended with, or to undefined when it resolved. */
  private async submit(m: Message): Promise<{ error: unknown } | undefined> {
    let parsed: { tx: WagerTransaction; inbox: InboxReceipt };
    try {
      parsed = parseMessage(m.Body);
      setLogContext({ walletId: parsed.tx.walletId, providerId: parsed.tx.providerId });
    } catch (error) {
      // Never reaches the use case, so nothing else records it.
      recordError(error, { channel: 'sqs' });
      return { error };
    }
    try {
      await this.repo.submitTransaction(parsed.tx, new Date(), parsed.inbox);
      return undefined;
    } catch (error) {
      return { error }; // recorded by the use case's observer
    }
  }

  private async handle(m: Message, queue: string, dlq: string): Promise<void> {
    const failed = await this.submit(m);
    let disposition: Disposition = failed ? dispositionFor(failed.error) : 'ack';
    const reason: DeliveryReason | 'NONE' = failed ? reasonOf(failed.error) : 'NONE';

    const attempt = Number(m.Attributes?.ApproximateReceiveCount ?? 1);
    if (disposition === 'retry' && attempt >= this.maxAttempts) disposition = 'dlq';

    if (disposition === 'retry') metrics.consumerRetries.inc({ reason });
    if (disposition === 'dlq') metrics.dlqMessages.inc({ reason });
    // A message moved to the DLQ is a permanent failure (error); one returned for another attempt is transient (warn).
    if (disposition !== 'ack') {
      const errorClass: ErrorClass = disposition === 'dlq' ? 'permanent' : 'transient';
      log(levelFor(errorClass), `sqs.${disposition}`, { disposition, attempt, failureCode: reason, errorClass });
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

/** Why a failed message is retried or DLQ'd: its body is not JSON, or the failure code of the error. */
function reasonOf(err: unknown): DeliveryReason {
  return err instanceof SyntaxError ? 'MALFORMED_JSON' : failureCodeOf(err);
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

/**
 * Correlation id of a queue message: the producer's envelope messageId when the body is readable, else
 * the SQS message id. An id that is not safe to log is replaced, as for X-Correlation-Id.
 */
export function correlationOf(m: Pick<Message, 'Body' | 'MessageId'>): string {
  let producerId: unknown;
  try {
    producerId = (JSON.parse(m.Body ?? '') as { messageId?: unknown }).messageId;
  } catch {
    producerId = undefined; // unreadable: parseEnvelope reports it below
  }
  return correlationIdFrom(typeof producerId === 'string' ? producerId : m.MessageId);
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
