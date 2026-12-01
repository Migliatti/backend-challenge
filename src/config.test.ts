import { describe, expect, test } from 'bun:test';
import { ConfigError, loadConfig, ROLES } from './config';

describe('loadConfig defaults', () => {
  test('a bare environment yields the local development configuration', () => {
    const config = loadConfig({});
    expect(config.role).toBe('api');
    expect(config.port).toBe(3000);
    expect(config.databaseUrl).toBe('postgres://app:app@localhost:5432/wagering');
    expect(config.awsRegion).toBe('us-east-1');
    expect(config.sqsEndpoint).toBe('http://localhost:4566');
    expect(config.sqsQueueName).toBe('wager-transactions.fifo');
    expect(config.sqsDlqName).toBe('wager-transactions-dlq.fifo');
    expect(config.sqsEventsQueueName).toBe('wallet-events.fifo');
    expect(config.sqsMaxAttempts).toBe(5);
    expect(config.pendingReferencePollMs).toBe(500);
  });

  test('the PENDING_REFERENCE retry policy defaults to 10 attempts, 15 minutes, 1s base, factor 2, 60s cap', () => {
    expect(loadConfig({}).pendingReferencePolicy).toEqual({
      baseDelayMs: 1000, factor: 2, maxDelayMs: 60_000, maxAttempts: 10, ttlMs: 900_000,
    });
  });
});

describe('loadConfig PENDING_REFERENCE retry policy', () => {
  test('reads every limit from its environment variable', () => {
    const config = loadConfig({
      PENDING_REFERENCE_MAX_ATTEMPTS: '3',
      PENDING_REFERENCE_TTL_MS: '5000',
      PENDING_REFERENCE_BACKOFF_BASE_MS: '250',
      PENDING_REFERENCE_BACKOFF_FACTOR: '3',
      PENDING_REFERENCE_BACKOFF_CAP_MS: '2000',
    });
    expect(config.pendingReferencePolicy).toEqual({ baseDelayMs: 250, factor: 3, maxDelayMs: 2000, maxAttempts: 3, ttlMs: 5000 });
  });

  test('rejects a limit that is not a positive integer, and names the variable', () => {
    for (const name of [
      'PENDING_REFERENCE_MAX_ATTEMPTS', 'PENDING_REFERENCE_TTL_MS', 'PENDING_REFERENCE_BACKOFF_BASE_MS',
      'PENDING_REFERENCE_BACKOFF_FACTOR', 'PENDING_REFERENCE_BACKOFF_CAP_MS',
    ]) {
      for (const raw of ['0', 'abc', '1.5', '-3']) {
        expect(() => loadConfig({ [name]: raw })).toThrow(name);
      }
    }
  });
});

describe('loadConfig PENDING_REFERENCE batch size', () => {
  test('defaults to 50 rows per sweep', () => {
    expect(loadConfig({}).pendingReferenceBatchSize).toBe(50);
  });

  test('reads PENDING_REFERENCE_BATCH_SIZE', () => {
    expect(loadConfig({ PENDING_REFERENCE_BATCH_SIZE: '7' }).pendingReferenceBatchSize).toBe(7);
  });

  test('rejects a batch size that is not a positive integer, and names the variable', () => {
    for (const raw of ['0', 'abc', '1.5', '-3', '1001']) {
      expect(() => loadConfig({ PENDING_REFERENCE_BATCH_SIZE: raw })).toThrow('PENDING_REFERENCE_BATCH_SIZE');
    }
  });
});

describe('loadConfig PENDING_REFERENCE lease', () => {
  test('defaults to 30 seconds', () => {
    expect(loadConfig({}).pendingReferenceLeaseMs).toBe(30_000);
  });

  test('reads PENDING_REFERENCE_LEASE_MS', () => {
    expect(loadConfig({ PENDING_REFERENCE_LEASE_MS: '2500' }).pendingReferenceLeaseMs).toBe(2500);
  });

  test('rejects a lease that is not a positive integer, and names the variable', () => {
    for (const raw of ['0', 'abc', '1.5', '-3']) {
      expect(() => loadConfig({ PENDING_REFERENCE_LEASE_MS: raw })).toThrow('PENDING_REFERENCE_LEASE_MS');
    }
  });
});

describe('loadConfig validation', () => {
  test('accepts each of the four roles', () => {
    expect([...ROLES]).toEqual(['api', 'consumer', 'outbox', 'pending-worker']);
    for (const role of ROLES) expect(loadConfig({ ROLE: role }).role).toBe(role);
  });

  test('the role alone decides what runs: no separate consumer switch is read from the environment', () => {
    const config = loadConfig({ ROLE: 'consumer', SQS_CONSUMER_ENABLED: 'false' });
    expect(config.role).toBe('consumer');
    expect(config).not.toHaveProperty('sqsConsumerEnabled');
  });

  test('rejects an unknown role and names the variable', () => {
    expect(() => loadConfig({ ROLE: 'worker' })).toThrow(ConfigError);
    expect(() => loadConfig({ ROLE: 'worker' })).toThrow(/ROLE/);
  });

  test('worker roles listen on OPS_PORT (default 3001), separate from the public PORT', () => {
    const config = loadConfig({});
    expect(config.opsPort).toBe(3001);
    expect(loadConfig({ OPS_PORT: '9100', PORT: '8080' })).toMatchObject({ opsPort: 9100, port: 8080 });
  });

  test('rejects an OPS_PORT that is not an integer in 1..65535', () => {
    for (const OPS_PORT of ['abc', '0', '70000']) {
      expect(() => loadConfig({ OPS_PORT })).toThrow(/OPS_PORT/);
    }
  });

  test('rejects a database URL that is not PostgreSQL', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://app:app@localhost/wagering' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'not a url' })).toThrow(/DATABASE_URL/);
  });

  test('a rejected DATABASE_URL is named but its credentials are never echoed', () => {
    const error = (() => { try { loadConfig({ DATABASE_URL: 'mysql://app:s3cret@db/wagering' }); } catch (e) { return e as ConfigError; } })();
    expect(error?.message).toContain('DATABASE_URL');
    expect(error?.message).not.toContain('s3cret');
  });

  test('a rejected SQS_ENDPOINT names the variable and shows the value', () => {
    expect(() => loadConfig({ SQS_ENDPOINT: 'localstack:4566' })).toThrow('SQS_ENDPOINT must be an http:// or https:// URL (got "localstack:4566")');
  });

  test('accepts postgres:// and postgresql:// URLs', () => {
    expect(loadConfig({ DATABASE_URL: 'postgresql://u:p@db:5432/x' }).databaseUrl).toBe('postgresql://u:p@db:5432/x');
  });

  test('rejects an AWS endpoint that is not http(s)', () => {
    expect(() => loadConfig({ SQS_ENDPOINT: 'localstack:4566' })).toThrow(/SQS_ENDPOINT/);
  });

  test('rejects a port that is not an integer in 1..65535', () => {
    for (const PORT of ['abc', '', '0', '70000', '3000.5']) {
      expect(() => loadConfig({ PORT })).toThrow(/PORT/);
    }
  });

  test('rejects queue names that are not FIFO queue names', () => {
    expect(() => loadConfig({ SQS_QUEUE_NAME: 'wager-transactions' })).toThrow(/SQS_QUEUE_NAME/);
    expect(() => loadConfig({ SQS_DLQ_NAME: 'bad name.fifo' })).toThrow(/SQS_DLQ_NAME/);
  });

  test('rejects a non-positive SQS_MAX_ATTEMPTS', () => {
    expect(() => loadConfig({ SQS_MAX_ATTEMPTS: '0' })).toThrow(/SQS_MAX_ATTEMPTS/);
  });

  test('reports every invalid variable in one error, so a bad deploy is fixed in one pass', () => {
    let error: unknown;
    try {
      loadConfig({ ROLE: 'worker', PORT: 'x', DATABASE_URL: 'mysql://h/db' });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('ROLE');
    expect(message).toContain('PORT');
    expect(message).toContain('DATABASE_URL');
  });
});

describe('loadConfig logging', () => {
  test('LOG_LEVEL defaults to info, and to silent under NODE_ENV=test (keeps test output readable)', () => {
    expect(loadConfig({}).logLevel).toBe('info');
    expect(loadConfig({ NODE_ENV: 'test' }).logLevel).toBe('silent');
    expect(loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'debug' }).logLevel).toBe('debug');
  });

  test('accepts each pino level name and rejects anything else, naming the variable', () => {
    for (const LOG_LEVEL of ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']) {
      expect(loadConfig({ LOG_LEVEL }).logLevel).toBe(LOG_LEVEL as never);
    }
    expect(() => loadConfig({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/);
  });

  test('INSTANCE_ID defaults to a fresh id per boot and must be safe to log', () => {
    const a = loadConfig({}).instanceId;
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(loadConfig({}).instanceId).not.toBe(a);
    expect(loadConfig({ INSTANCE_ID: 'api-1' }).instanceId).toBe('api-1');
    expect(() => loadConfig({ INSTANCE_ID: 'bad id with spaces' })).toThrow(/INSTANCE_ID/);
  });
});
