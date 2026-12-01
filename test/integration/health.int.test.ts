import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eventually, pauseService, startService, stopService, unpauseService } from '../infra';
import { startApp, testConfig, type RunningApp } from '../harness';

describe('health endpoints (real Postgres + LocalStack)', () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startApp(testConfig());
  });
  afterAll(async () => {
    await app?.close();
  });

  test('GET /health/live returns 200 without auth', async () => {
    const res = await fetch(`${app.url}/health/live`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  test('GET /health/ready returns 200 when Postgres and SQS are reachable', async () => {
    const res = await fetch(`${app.url}/health/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'ok',
      checks: { postgres: 'up', sqs: 'up' },
    });
  });
});

/**
 * Ticket 1.4: readiness fails and names the dependency that is down. Outages are
 * real: the Postgres / LocalStack containers of the test stack are stopped or
 * paused, and always brought back afterwards.
 */
describe('readiness when a real dependency is down', () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startApp(testConfig());
  });
  afterAll(async () => {
    // A paused container must be unpaused before it can be started again.
    for (const restore of [() => unpauseService('postgres'), () => startService('postgres'), () => startService('localstack')]) {
      try {
        restore();
      } catch {
        // already in the desired state
      }
    }
    await app?.close();
  });

  const ready = async () => {
    const res = await fetch(`${app.url}/health/ready`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const recovered = () =>
    eventually(async () => ((await ready()).status === 200 ? true : undefined), 60_000);

  test('Postgres stopped: 503 names postgres as down, sqs stays up; restarted: ready again', async () => {
    stopService('postgres');
    try {
      const res = await ready();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'error', checks: { postgres: 'down', sqs: 'up' } });
    } finally {
      startService('postgres');
    }
    expect(await recovered()).toBe(true);
  }, 120_000);

  test('LocalStack stopped: 503 names sqs as down, postgres stays up; restarted: ready again', async () => {
    stopService('localstack');
    try {
      const res = await ready();
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'error', checks: { postgres: 'up', sqs: 'down' } });
    } finally {
      startService('localstack');
    }
    expect(await recovered()).toBe(true);
  }, 120_000);

  test('a hung Postgres fails readiness within the timeout instead of hanging the probe', async () => {
    pauseService('postgres');
    try {
      const started = Date.now();
      // The probe must answer on its own: the client gives up after 10s, which fails the test instead of hanging it.
      const res = await fetch(`${app.url}/health/ready`, { signal: AbortSignal.timeout(10_000) });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ checks: { postgres: 'down', sqs: 'up' } });
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      unpauseService('postgres');
    }
    expect(await recovered()).toBe(true);
  }, 120_000);
});
