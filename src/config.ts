export interface AppConfig {
  port: number;
  databaseUrl: string;
  awsRegion: string;
  sqsEndpoint: string;
  sqsQueueName: string;
  sqsReadyTimeoutMs: number;
  sqsEventsQueueName: string;
  outboxPollMs: number;
  sqsDlqName: string;
  sqsMaxAttempts: number;
  sqsConsumerEnabled: boolean;
  /** PENDING_REFERENCE reprocessing poll interval (0 disables). */
  pendingReferencePollMs: number;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl:
      env.DATABASE_URL ?? `postgres://app:app@localhost:${env.POSTGRES_PORT ?? 5432}/wagering`,
    awsRegion: env.AWS_REGION ?? 'us-east-1',
    sqsEndpoint: env.SQS_ENDPOINT ?? `http://localhost:${env.LOCALSTACK_PORT ?? 4566}`,
    sqsQueueName: env.SQS_QUEUE_NAME ?? 'wager-transactions.fifo',
    sqsReadyTimeoutMs: Number(env.SQS_READY_TIMEOUT_MS ?? 3000),
    sqsEventsQueueName: env.SQS_EVENTS_QUEUE_NAME ?? 'wallet-events.fifo',
    outboxPollMs: Number(env.OUTBOX_POLL_MS ?? 1000),
    sqsDlqName: env.SQS_DLQ_NAME ?? 'wager-transactions-dlq.fifo',
    sqsMaxAttempts: Number(env.SQS_MAX_ATTEMPTS ?? 5),
    sqsConsumerEnabled: (env.SQS_CONSUMER_ENABLED ?? 'true') !== 'false',
    pendingReferencePollMs: Number(env.PENDING_REFERENCE_POLL_MS ?? 1000),
  };
}
