import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { createTestWallet, scrapeMetrics, startApp, testConfig, type RunningApp, type TestWallet } from '../harness';

/**
 * Ticket 1.4: `GET /metrics` is an unauthenticated Prometheus endpoint served by
 * prom-client, with the process's default metrics.
 * Spec 6.3: every metric of stories 11 to 19 is exposed under its spec name, and no label outside
 * the fixed list (nor any entity id) appears in the exposition.
 */
let app: RunningApp;

/** Stories 11 to 19, by spec name. The exposition must name each one, even before its first sample. */
const SPEC_METRICS = [
  'wager_transactions_total',
  'idempotent_replays_total',
  'inbox_duplicates_total',
  'idempotency_conflicts_total',
  'consumer_retries_total',
  'dlq_messages_total',
  'wallet_lock_wait_seconds',
  'wallet_lock_timeouts_total',
  'outbox_pending_events',
  'outbox_lag_seconds',
  'outbox_publish_attempts_total',
  'wager_processing_duration_seconds',
  'pending_reference_transactions',
  'pending_reference_attempts_total',
  'pending_reference_expired_total',
  'wallet_reconciliation_divergence_total',
];
const ALLOWED_LABELS = ['channel', 'kind', 'status', 'failure_code', 'reason', 'result', 'role'];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const metricsText = async () => (await fetch(`${app.url}/metrics`)).text();

/** Label names used by the samples. `le` is Prometheus's histogram bucket bound; `nodejs_version_info` is prom-client's runtime build info. */
function labelNamesIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#') || line.startsWith('nodejs_version_info')) continue;
    const labels = line.match(/^[^{ ]+\{(.*)\} /)?.[1] ?? '';
    for (const m of labels.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="/g)) names.add(m[1]!);
  }
  names.delete('le');
  return names;
}

const betBody = (w: TestWallet, amount: string, externalTransactionId = randomUUID()) => ({
  providerId: 'provider-metrics', externalTransactionId, playerId: w.playerId, walletId: w.walletId,
  roundId: 'round-m', gameId: 'game-m', kind: 'BET', money: { amount, currency: w.currency },
});
const submit = (body: object, key: string) =>
  fetch(`${app.url}/wagering/transactions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify(body),
  });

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

  test('exposes every metric of stories 11 to 19 under its spec name', async () => {
    const body = await metricsText();
    for (const name of SPEC_METRICS) {
      expect(body).toMatch(new RegExp(`^# TYPE ${name} (counter|gauge|histogram)$`, 'm'));
    }
  });

  test('no label outside the fixed list, and no entity id, appears after real traffic', async () => {
    const w = await createTestWallet(app, { amount: '10.00' });
    await submit(betBody(w, '1.00'), `k-${randomUUID()}`);
    const body = await metricsText();
    expect([...labelNamesIn(body)].filter((label) => !ALLOWED_LABELS.includes(label))).toEqual([]);
    expect(body).not.toMatch(UUID);
    expect(body).not.toContain(w.walletId);
    expect(body).not.toContain(w.playerId);
  });
});

describe('metrics move with the scenarios they count', () => {
  test('a replayed Idempotency-Key counts as an HTTP replay', async () => {
    const replays = 'idempotent_replays_total{channel="http"}';
    const before = (await scrapeMetrics(app)).get(replays) ?? 0;
    const w = await createTestWallet(app, { amount: '10.00' });
    const body = betBody(w, '1.00');
    const key = `k-${randomUUID()}`;
    await submit(body, key);
    await submit(body, key);
    expect((await scrapeMetrics(app)).get(replays)).toBe(before + 1);
  });

  test('a reused Idempotency-Key with another payload counts as a conflict', async () => {
    const before = await scrapeMetrics(app);
    const w = await createTestWallet(app, { amount: '10.00' });
    const key = `k-${randomUUID()}`;
    await submit(betBody(w, '1.00'), key);
    const conflict = await submit(betBody(w, '2.00'), key);
    expect(conflict.status).toBe(409);
    const after = await scrapeMetrics(app);
    expect(after.get('idempotency_conflicts_total{channel="http"}')).toBe(
      (before.get('idempotency_conflicts_total{channel="http"}') ?? 0) + 1,
    );
    expect(after.get('wager_errors_total{channel="http",failure_code="IDEMPOTENCY_CONFLICT"}')).toBe(
      (before.get('wager_errors_total{channel="http",failure_code="IDEMPOTENCY_CONFLICT"}') ?? 0) + 1,
    );
  });

  test('a bet over the balance counts as a REJECTED BET with its failure code', async () => {
    const rejected = 'wager_transactions_total{channel="http",kind="BET",status="REJECTED",failure_code="INSUFFICIENT_FUNDS"}';
    const before = (await scrapeMetrics(app)).get(rejected) ?? 0;
    const w = await createTestWallet(app, { amount: '5.00' });
    await submit(betBody(w, '50.00'), `k-${randomUUID()}`);
    expect((await scrapeMetrics(app)).get(rejected)).toBe(before + 1);
  });

  test('every Wallet row lock is timed, by the channel that waited for it', async () => {
    const httpCount = 'wallet_lock_wait_seconds_count{channel="http"}';
    const before = (await scrapeMetrics(app)).get(httpCount) ?? 0;
    const w = await createTestWallet(app, { amount: '10.00' });
    await submit(betBody(w, '1.00'), `k-${randomUUID()}`);
    expect((await scrapeMetrics(app)).get(httpCount)).toBeGreaterThan(before);
  });
});
