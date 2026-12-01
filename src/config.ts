/** Process roles (ADR 0003). One codebase, the role is chosen by `ROLE`. */
export const ROLES = ['api', 'consumer', 'outbox', 'pending-worker'] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  role: Role;
  /** Public HTTP port; only the `api` role binds it. */
  port: number;
  /** Health and metrics port of the worker roles (consumer, outbox, pending-worker). Never the public port. */
  opsPort: number;
  databaseUrl: string;
  awsRegion: string;
  sqsEndpoint: string;
  sqsQueueName: string;
  /** Budget, in ms, of each dependency check behind `GET /health/ready`. */
  readyTimeoutMs: number;
  sqsEventsQueueName: string;
  outboxPollMs: number;
  sqsDlqName: string;
  sqsMaxAttempts: number;
  sqsConsumerEnabled: boolean;
  /** PENDING_REFERENCE reprocessing poll interval (0 disables). */
  pendingReferencePollMs: number;
}

/** Thrown at boot when the environment does not describe a usable process. Lists every problem. */
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const FIFO_QUEUE_NAME = /^[A-Za-z0-9_-]{1,75}\.fifo$/;
const INTEGER = /^\d+$/;

export function loadConfig(env: Env = process.env): AppConfig {
  const problems: string[] = [];

  const integer = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!INTEGER.test(raw) || value < min || value > max) {
      problems.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return value;
  };

  const text = (name: string, fallback: string): string => env[name] ?? fallback;

  const httpUrl = (name: string, fallback: string): string => {
    const raw = text(name, fallback);
    try {
      if (['http:', 'https:'].includes(new URL(raw).protocol)) return raw;
    } catch {
      // reported below
    }
    problems.push(`${name} must be an http:// or https:// URL (got "${raw}")`);
    return fallback;
  };

  const databaseUrl = (): string => {
    const fallback = `postgres://app:app@localhost:${env.POSTGRES_PORT ?? 5432}/wagering`;
    const raw = text('DATABASE_URL', fallback);
    try {
      if (['postgres:', 'postgresql:'].includes(new URL(raw).protocol)) return raw;
    } catch {
      // reported below
    }
    problems.push('DATABASE_URL must be a postgres:// or postgresql:// URL');
    return fallback;
  };

  const fifoName = (name: string, fallback: string): string => {
    const raw = text(name, fallback);
    if (FIFO_QUEUE_NAME.test(raw)) return raw;
    problems.push(`${name} must be a FIFO queue name ending in .fifo (got "${raw}")`);
    return fallback;
  };

  const role = text('ROLE', 'api');
  if (!(ROLES as readonly string[]).includes(role)) {
    problems.push(`ROLE must be one of ${ROLES.join(', ')} (got "${role}")`);
  }

  const config: AppConfig = {
    role: (ROLES as readonly string[]).includes(role) ? (role as Role) : 'api',
    port: integer('PORT', 3000, 1, 65535),
    opsPort: integer('OPS_PORT', 3001, 1, 65535),
    databaseUrl: databaseUrl(),
    awsRegion: text('AWS_REGION', 'us-east-1'),
    sqsEndpoint: httpUrl('SQS_ENDPOINT', `http://localhost:${env.LOCALSTACK_PORT ?? 4566}`),
    sqsQueueName: fifoName('SQS_QUEUE_NAME', 'wager-transactions.fifo'),
    readyTimeoutMs: integer('READY_TIMEOUT_MS', 3000, 0),
    sqsEventsQueueName: fifoName('SQS_EVENTS_QUEUE_NAME', 'wallet-events.fifo'),
    outboxPollMs: integer('OUTBOX_POLL_MS', 1000, 0),
    sqsDlqName: fifoName('SQS_DLQ_NAME', 'wager-transactions-dlq.fifo'),
    sqsMaxAttempts: integer('SQS_MAX_ATTEMPTS', 5, 1),
    sqsConsumerEnabled: (env.SQS_CONSUMER_ENABLED ?? 'true') !== 'false',
    pendingReferencePollMs: integer('PENDING_REFERENCE_POLL_MS', 1000, 0),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
