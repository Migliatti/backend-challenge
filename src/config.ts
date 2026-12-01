export interface AppConfig {
  port: number;
  databaseUrl: string;
  awsRegion: string;
  sqsEndpoint: string;
  sqsQueueName: string;
  sqsReadyTimeoutMs: number;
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
  };
}
