import { Inject, Injectable, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { WagerTransactionConsumer } from './wagering.consumer';

/** Long-polls the wager-transactions queue while the app runs; on shutdown (SIGTERM) drains in-flight work. */
@Injectable()
export class WagerConsumerWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly consumer: WagerTransactionConsumer;
  private loop?: Promise<void>;
  private stopped = false;

  constructor(repo: WageringRepository, sqs: SQSClient, @Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.consumer = new WagerTransactionConsumer(repo, sqs, {
      queueName: config.sqsQueueName, dlqName: config.sqsDlqName, maxAttempts: config.sqsMaxAttempts,
    });
  }

  onApplicationBootstrap(): void {
    if (!this.config.sqsConsumerEnabled) return;
    this.loop = (async () => {
      while (!this.stopped) {
        await this.consumer.pollOnce().catch(() => new Promise((r) => setTimeout(r, 1000)));
      }
    })();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    await this.consumer.stop();
    await this.loop;
  }
}
