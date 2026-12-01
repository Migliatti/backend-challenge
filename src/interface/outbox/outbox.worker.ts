import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { OutboxPublisher, SqsEventSink } from '../../infrastructure/outbox/outbox.publisher';

/** Polls the outbox every `outboxPollMs` (0 disables). Safe to run on many instances. */
@Injectable()
export class OutboxWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<unknown>;
  private stopped = false;
  private readonly publisher: OutboxPublisher;

  constructor(orm: MikroORM, sqs: SQSClient, @Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.publisher = new OutboxPublisher(orm, new SqsEventSink(sqs, config.sqsEventsQueueName));
  }

  onApplicationBootstrap(): void {
    if (this.config.outboxPollMs > 0) this.schedule();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.publisher.publishBatch().catch(() => undefined).finally(() => this.schedule());
    }, this.config.outboxPollMs);
  }
}
