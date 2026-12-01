import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { startApp, testConfig, type RunningApp } from '../harness';

/**
 * Ticket 1.4: `GET /metrics` is an unauthenticated Prometheus endpoint served by
 * prom-client, with the process's default metrics.
 */
let app: RunningApp;

beforeAll(async () => {
  // The scrape reads the outbox backlog, so the schema must exist (the migrate service does this in compose).
  const orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
  await orm.getMigrator().up();
  await orm.close(true);
  app = await startApp(testConfig());
});
afterAll(async () => {
  await app?.close();
});

// One exposition line: a `# HELP` / `# TYPE` comment, or `name{labels} value`.
// The value may be a number, +Inf/-Inf or NaN (event-loop lag gauges are NaN until the first sample;
// prom-client writes "Nan", and Prometheus parses non-finite values case-insensitively).
const SAMPLE_LINE = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? (nan|[-+]?inf|[-+]?[0-9.]+([eE][-+]?[0-9]+)?)$/i;
const COMMENT_LINE = /^# (HELP|TYPE) [a-zA-Z_:][a-zA-Z0-9_:]* .+$/;

describe('GET /metrics (Prometheus, real stack)', () => {
  test('answers without auth with the Prometheus text content type', async () => {
    const res = await fetch(`${app.url}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('content-type')).toContain('version=0.0.4');
  });

  test('every line of the body is valid Prometheus exposition', async () => {
    const body = await (await fetch(`${app.url}/metrics`)).text();
    const lines = body.split('\n').filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    const invalid = lines.filter((line) => !COMMENT_LINE.test(line) && !SAMPLE_LINE.test(line));
    expect(invalid).toEqual([]);
  });

  test('includes the default process metrics', async () => {
    const body = await (await fetch(`${app.url}/metrics`)).text();
    expect(body).toContain('# TYPE process_cpu_user_seconds_total counter');
    expect(body).toContain('# TYPE process_resident_memory_bytes gauge');
  });
});
