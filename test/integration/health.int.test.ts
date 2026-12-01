import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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

describe('readiness when dependencies are unreachable', () => {
  test('returns 503 with postgres down', async () => {
    const app = await startApp({ ...testConfig(), databaseUrl: 'postgres://app:app@127.0.0.1:1/app' });
    try {
      const res = await fetch(`${app.url}/health/ready`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ status: 'error', checks: { postgres: 'down', sqs: 'up' } });
    } finally {
      await app.close();
    }
  });

  test('returns 503 with sqs down', async () => {
    const app = await startApp({ ...testConfig(), sqsEndpoint: 'http://127.0.0.1:1' });
    try {
      const res = await fetch(`${app.url}/health/ready`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ status: 'error', checks: { postgres: 'up', sqs: 'down' } });
    } finally {
      await app.close();
    }
  });
});
