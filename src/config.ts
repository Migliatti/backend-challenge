import { randomUUID } from 'node:crypto';
import { DEFAULT_PENDING_REFERENCE_POLICY, type PendingReferencePolicy } from './domain/wagering/pending-reference';

/** Process roles (ADR 0003). One codebase, the role is chosen by `ROLE`. */
export const ROLES = ['api', 'consumer', 'outbox', 'pending-worker'] as const;
export type Role = (typeof ROLES)[number];

/** pino level names accepted by `LOG_LEVEL`. */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevelName = (typeof LOG_LEVELS)[number];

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
  /** PENDING_REFERENCE reprocessing poll interval (0 disables). */
  pendingReferencePollMs: number;
  /** Minimum level written to stdout. Defaults to `silent` under NODE_ENV=test. */
  logLevel: LogLevelName;
  /** Identifies this process in every log line. Defaults to a fresh id per boot. */
  instanceId: string;
  /** PENDING_REFERENCE retry limits: attempts, TTL, backoff base, factor and cap (README 7.1). */
  pendingReferencePolicy: PendingReferencePolicy;
  /** Rows the pending-worker leases and processes per sweep (PENDING_REFERENCE_BATCH_SIZE). */
  pendingReferenceBatchSize: number;
  /** How long a sweep's claim keeps its rows away from other instances (PENDING_REFERENCE_LEASE_MS). */
  pendingReferenceLeaseMs: number;
  /** Max wait, in ms, for the wallet row lock before the request fails as a transient 503. */
  wagerLockTimeoutMs: number;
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
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const INTEGER = /^\d+$/;
const HTTP_SCHEMES = ['http:', 'https:'];
const POSTGRES_SCHEMES = ['postgres:', 'postgresql:'];
/** Upper bounds that keep retry timestamps inside a sane range (7 days for times, 1000 lookups). */
const MAX_RETRY_TIME_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RETRY_ATTEMPTS = 1000;
const MAX_BACKOFF_FACTOR = 10;
const MAX_BATCH_SIZE = 1000;
/** Default wait, in ms, for a wallet row lock (WAGER_LOCK_TIMEOUT_MS). */
const DEFAULT_WAGER_LOCK_TIMEOUT_MS = 5000;

const isRole = (value: string): value is Role => (ROLES as readonly string[]).includes(value);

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

  /**
   * A URL variable whose scheme must be one of `schemes`; otherwise the fallback is used and the
   * problem recorded. `secret` URLs (they may carry credentials) are never echoed in the message.
   */
  const url = (name: string, fallback: string, schemes: string[], expected: string, secret = false): string => {
    const raw = text(name, fallback);
    try {
      if (schemes.includes(new URL(raw).protocol)) return raw;
    } catch {
      // reported below
    }
    const shown = secret ? '<redacted>' : `"${raw}"`;
    problems.push(`${name} must be ${expected} (got ${shown})`);
    return fallback;
  };

  const fifoName = (name: string, fallback: string): string => {
    const raw = text(name, fallback);
    if (FIFO_QUEUE_NAME.test(raw)) return raw;
    problems.push(`${name} must be a FIFO queue name ending in .fifo (got "${raw}")`);
    return fallback;
  };

  const rawRole = text('ROLE', 'api');
  if (!isRole(rawRole)) problems.push(`ROLE must be one of ${ROLES.join(', ')} (got "${rawRole}")`);

  const rawLogLevel = text('LOG_LEVEL', env.NODE_ENV === 'test' ? 'silent' : 'info');
  const logLevel = (LOG_LEVELS as readonly string[]).includes(rawLogLevel) ? (rawLogLevel as LogLevelName) : undefined;
  if (logLevel === undefined) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${rawLogLevel}")`);

  const rawInstanceId = text('INSTANCE_ID', randomUUID());
  if (!SAFE_ID.test(rawInstanceId)) problems.push(`INSTANCE_ID must be 1-128 letters, digits, "." "_" ":" or "-" (got "${rawInstanceId}")`);

  const config: AppConfig = {
    role: isRole(rawRole) ? rawRole : 'api',
    port: integer('PORT', 3000, 1, 65535),
    opsPort: integer('OPS_PORT', 3001, 1, 65535),
    databaseUrl: url(
      'DATABASE_URL', `postgres://app:app@localhost:${env.POSTGRES_PORT ?? 5432}/wagering`,
      POSTGRES_SCHEMES, 'a postgres:// or postgresql:// URL', true,
    ),
    awsRegion: text('AWS_REGION', 'us-east-1'),
    sqsEndpoint: url('SQS_ENDPOINT', `http://localhost:${env.LOCALSTACK_PORT ?? 4566}`, HTTP_SCHEMES, 'an http:// or https:// URL'),
    sqsQueueName: fifoName('SQS_QUEUE_NAME', 'wager-transactions.fifo'),
    readyTimeoutMs: integer('READY_TIMEOUT_MS', 3000, 0),
    sqsEventsQueueName: fifoName('SQS_EVENTS_QUEUE_NAME', 'wallet-events.fifo'),
    outboxPollMs: integer('OUTBOX_POLL_MS', 1000, 0),
    sqsDlqName: fifoName('SQS_DLQ_NAME', 'wager-transactions-dlq.fifo'),
    sqsMaxAttempts: integer('SQS_MAX_ATTEMPTS', 5, 1),
    pendingReferencePollMs: integer('PENDING_REFERENCE_POLL_MS', 500, 0),
    pendingReferencePolicy: {
      baseDelayMs: integer('PENDING_REFERENCE_BACKOFF_BASE_MS', DEFAULT_PENDING_REFERENCE_POLICY.baseDelayMs, 1, MAX_RETRY_TIME_MS),
      factor: integer('PENDING_REFERENCE_BACKOFF_FACTOR', DEFAULT_PENDING_REFERENCE_POLICY.factor, 1, MAX_BACKOFF_FACTOR),
      maxDelayMs: integer('PENDING_REFERENCE_BACKOFF_CAP_MS', DEFAULT_PENDING_REFERENCE_POLICY.maxDelayMs, 1, MAX_RETRY_TIME_MS),
      maxAttempts: integer('PENDING_REFERENCE_MAX_ATTEMPTS', DEFAULT_PENDING_REFERENCE_POLICY.maxAttempts, 1, MAX_RETRY_ATTEMPTS),
      ttlMs: integer('PENDING_REFERENCE_TTL_MS', DEFAULT_PENDING_REFERENCE_POLICY.ttlMs, 1, MAX_RETRY_TIME_MS),
    },
    logLevel: logLevel ?? 'info',
    instanceId: rawInstanceId,
    pendingReferenceBatchSize: integer('PENDING_REFERENCE_BATCH_SIZE', 50, 1, MAX_BATCH_SIZE),
    pendingReferenceLeaseMs: integer('PENDING_REFERENCE_LEASE_MS', 30_000, 1, MAX_RETRY_TIME_MS),
    wagerLockTimeoutMs: integer('WAGER_LOCK_TIMEOUT_MS', DEFAULT_WAGER_LOCK_TIMEOUT_MS, 1),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
