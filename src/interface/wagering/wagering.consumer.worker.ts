import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SQSClient } from '@aws-sdk/client-sqs';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { runWithLogContext } from '../../infrastructure/observability/correlation';
import { log } from '../../infrastructure/observability/logger';
import { errorClassOf, levelFor } from '../../infrastructure/observability/error-class';
import { WagerTransactionConsumer } from './wagering.consumer';

/** Long-polls the wager-transactions queue while the app runs; on shutdown (SIGTERM) drains in-flight work. */
@Injectable()
export class WagerConsumerWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly consumer: WagerTransactionConsumer;
  private loop?: Promise<void>;
  private stopped = false;

  constructor(repo: WageringRepository, sqs: SQSClient, @Inject(APP_CONFIG) config: AppConfig) {
    this.consumer = new WagerTransactionConsumer(repo, sqs, {
      queueName: config.sqsQueueName, dlqName: config.sqsDlqName, maxAttempts: config.sqsMaxAttempts,
    });
  }

  onApplicationBootstrap(): void {
    this.loop = (async () => {
      while (!this.stopped) {
        // A failed receive cycle is logged under its own id; the messages of a cycle carry theirs.
        await runWithLogContext({ correlationId: randomUUID() }, () => this.consumer.pollOnce()).catch((error: unknown) => {
          const errorClass = errorClassOf(error);
          log(levelFor(errorClass), 'sqs.cycle_failed', { errorClass });
          return new Promise((r) => setTimeout(r, 1000));
        });
      }
    })();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    await this.consumer.stop();
    await this.loop;
  }
}
