import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueUrlCommand, ReceiveMessageCommand,
  SendMessageCommand, type Message, type SQSClient,
} from '@aws-sdk/client-sqs';
import { FailureCode, OUTCOME_BY_FAILURE_CODE, OutcomeClass, WageringError } from '../domain/wagering/failure-code';
import { classifyInfraError, parseTransaction, recordError, recordOutcome } from './wagering.controller';
import { log } from '../observability/logger';
import { metrics } from '../observability/metrics';
import type { WageringRepository } from './wagering.repository';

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

/** Business/terminal outcomes are acked; transient ones retried; anything else is permanent (DLQ). */
function dispositionFor(err: unknown): Disposition {
  const e = err instanceof WageringError ? err : classifyInfraError(err);
  switch (OUTCOME_BY_FAILURE_CODE[e.code]) {
    case OutcomeClass.TransientFailure: return 'retry';
    case OutcomeClass.NotFound:
    case OutcomeClass.IdempotencyConflict:
    case OutcomeClass.BusinessRejection: return 'ack';
    default: return 'dlq';
  }
}

/**
 * Consumes `WagerTransactionRequested` messages through the same use case as
 * HTTP (`parseTransaction` + `WageringRepository.submitBet`). The inbox row is
 * written inside that SQL transaction; the message is deleted only after commit.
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
    private readonly repo: Pick<WageringRepository, 'submitBet'>,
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
      await this.handle(m, queue, dlq);
    }
  }

  private async handle(m: Message, queue: string, dlq: string): Promise<void> {
    let disposition: Disposition = 'ack';
    try {
      const envelope = JSON.parse(m.Body ?? '') as { messageId?: unknown; data?: Record<string, unknown> };
      if (typeof envelope.messageId !== 'string' || !envelope.messageId)
        throw new WageringError(FailureCode.InvalidPayload, 'messageId is required');
      const key = envelope.data?.idempotencyKey;
      const tx = parseTransaction(typeof key === 'string' ? key : undefined, envelope.data);
      const started = performance.now();
      const r = await this.repo.submitBet(tx, new Date(), { consumerName: CONSUMER_NAME, messageId: envelope.messageId });
      recordOutcome(r, tx, { correlationId: typeof key === 'string' ? key : undefined, messageId: envelope.messageId }, started);
    } catch (err) {
      recordError(err, { messageId: m.MessageId });
      disposition = err instanceof SyntaxError ? 'dlq' : dispositionFor(err);
    }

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
