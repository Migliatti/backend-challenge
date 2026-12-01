import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startApp, testConfig, type RunningApp } from '../harness';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('x-correlation-id on every response', () => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await startApp(testConfig());
  });

  afterAll(async () => {
    await app.close();
  });

  test('echoes a safe id sent by the caller', async () => {
    const res = await fetch(`${app.url}/health/live`, { headers: { 'x-correlation-id': 'req-abc.1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-correlation-id')).toBe('req-abc.1');
  });

  test('mints a UUID when the caller sends none', async () => {
    const res = await fetch(`${app.url}/health/live`);
    expect(res.headers.get('x-correlation-id')).toMatch(UUID);
  });

  test('replaces an unsafe or oversized id instead of echoing it into logs', async () => {
    const oversized = 'a'.repeat(200);
    const res = await fetch(`${app.url}/health/live`, { headers: { 'x-correlation-id': oversized } });
    const id = res.headers.get('x-correlation-id');
    expect(id).not.toBe(oversized);
    expect(id).toMatch(UUID);
  });
});
