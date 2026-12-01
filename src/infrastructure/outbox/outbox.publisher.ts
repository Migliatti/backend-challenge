import { GetQueueUrlCommand, SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { OutboxMessage } from '../../domain/events/outbox-message';
import { metrics } from '../observability/metrics';
import { currentCorrelationId, runWithLogContext } from '../observability/correlation';
import { log } from '../observability/logger';
import { levelFor, type ErrorClass } from '../observability/error-class';
import type { IntegrationEvent } from '../../domain/events/integration-event';
import { randomUUID } from 'node:crypto';

/** Where published events go. Must be safe to call twice for the same message. */
export interface EventSink {
  publish(message: OutboxMessage): Promise<void>;
}

/** A claimed row: the message, and the correlation id its unit of work stored with it (log context only). */
export interface ClaimedMessage {
  readonly message: OutboxMessage;
  readonly correlationId?: string;
}

type Exec = (q: string, p: unknown[]) => Promise<any[]>;

/**
 * Inserts the events' outbox rows using the caller's transaction (`run`). The running unit of work's
 * correlation id is stored with each row, so the publisher logs under the same id.
 */
export async function enqueueOutbox(run: Exec, events: IntegrationEvent<unknown>[]): Promise<void> {
  const correlationId = currentCorrelationId() ?? null;
  for (const m of events.map((e) => OutboxMessage.enqueue(e))) {
    await run(
      `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at, correlation_id)
       values (?, ?, ?, ?::jsonb, ?, ?, ?, ?)`,
      [m.id, m.aggregateId, m.eventType, JSON.stringify(m.payload), m.occurredAt, m.attempts, m.nextAttemptAt, correlationId],
    );
  }
}

export interface OutboxPublisherOptions {
  batchSize?: number;
  /** How long a claimed row stays invisible to other publishers. */
  leaseMs?: number;
}

/**
 * Claims due rows atomically (FOR UPDATE SKIP LOCKED + lease on next_attempt_at),
 * publishes them, then marks published or schedules a backoff retry. If the
 * process dies between claim and mark, the lease expires and any instance
 * retakes the row: delivery is at-least-once, consumers dedupe on eventId.
 */
export class OutboxPublisher {
  private readonly batchSize: number;
  private readonly leaseMs: number;

  constructor(
    private readonly orm: MikroORM,
    private readonly sink: EventSink,
    opts: OutboxPublisherOptions = {},
  ) {
    this.batchSize = opts.batchSize ?? 50;
    this.leaseMs = opts.leaseMs ?? 30_000;
  }

  async claim(now: Date = new Date()): Promise<ClaimedMessage[]> {
    const rows = await this.orm.em.getConnection().execute(
      `update outbox_messages set next_attempt_at = ?
       where id in (
         select id from outbox_messages
         where published_at is null and next_attempt_at <= ?
         order by occurred_at limit ? for update skip locked)
       returning *`,
      [new Date(now.getTime() + this.leaseMs), now, this.batchSize],
    );
    return rows
      .map((r: any) => ({
        message: OutboxMessage.rehydrate({
          id: r.id, aggregateId: r.aggregate_id, eventType: r.event_type, payload: r.payload,
          occurredAt: new Date(r.occurred_at), attempts: r.attempts, nextAttemptAt: new Date(r.next_attempt_at),
        }),
        correlationId: r.correlation_id ?? undefined,
      }))
      .sort((a: ClaimedMessage, b: ClaimedMessage) => a.message.occurredAt.getTime() - b.message.occurredAt.getTime());
  }

  /**
   * Samples the backlog into the outbox gauges, read from the database clock so every instance
   * reports the same lag. Called periodically by the outbox role.
   */
  async sampleBacklog(): Promise<void> {
    const [row] = await this.orm.em.getConnection().execute(
      `select count(*) as pending,
              coalesce(extract(epoch from (now() - min(occurred_at))), 0) as lag_seconds
       from outbox_messages where published_at is null`,
    );
    metrics.outboxPendingEvents.set(Number(row?.pending ?? 0));
    metrics.outboxLagSeconds.set(Math.max(0, Number(row?.lag_seconds ?? 0)));
  }

  /** Returns how many messages were published. */
  async publishBatch(now: Date = new Date()): Promise<number> {
    const conn = this.orm.em.getConnection();
    let published = 0;
    for (const { message: m, correlationId } of await this.claim(now)) {
      // Each row is its own unit of work: its lines carry the correlation id it was written under and its event id.
      await runWithLogContext({ correlationId: correlationId ?? randomUUID(), messageId: m.id }, async () => {
        try {
          await this.sink.publish(m);
          m.markPublished(new Date());
          await conn.execute(`update outbox_messages set published_at = ? where id = ?`, [m.publishedAt, m.id]);
          published++;
          metrics.outboxPublishAttempts.inc({ result: 'published' });
          log('info', 'outbox.published', { eventType: m.eventType });
        } catch {
          metrics.outboxPublishAttempts.inc({ result: 'failed' });
          m.scheduleRetry(now);
          await conn.execute(`update outbox_messages set attempts = ?, next_attempt_at = ? where id = ?`, [
            m.attempts, m.nextAttemptAt, m.id,
          ]);
          // Publishing is retried with backoff, so a failure is transient by definition.
          const errorClass: ErrorClass = 'transient';
          log(levelFor(errorClass), 'outbox.publish_failed', { eventType: m.eventType, errorClass, attempts: m.attempts });
        }
      });
    }
    return published;
  }
}

/** Publishes to a FIFO queue: grouped by aggregate, deduplicated by eventId. */
export class SqsEventSink implements EventSink {
  private queueUrl?: Promise<string>;

  constructor(private readonly sqs: SQSClient, private readonly queueName: string) {}

  async publish(m: OutboxMessage): Promise<void> {
    this.queueUrl ??= this.sqs
      .send(new GetQueueUrlCommand({ QueueName: this.queueName }))
      .then((r) => r.QueueUrl!)
      .catch((e) => { this.queueUrl = undefined; throw e; });
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: await this.queueUrl,
        MessageBody: JSON.stringify(m.payload),
        MessageGroupId: m.aggregateId,
        MessageDeduplicationId: m.id,
      }),
    );
  }
}
