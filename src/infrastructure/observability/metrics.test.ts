import { describe, expect, test } from 'bun:test';
import { Registry } from 'prom-client';
import {
  ALLOWED_LABELS, CATALOG, createMetrics, registerDefaultMetrics, registry, type MetricName,
} from './metrics';

/** Spec 6 stories 11 to 19 plus the gauges of stories 16 and 18: the names operators alert on. */
const SPEC_METRICS: readonly MetricName[] = [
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

describe('metric catalog', () => {
  test('declares every metric of stories 11 to 19 under its spec name', () => {
    for (const name of SPEC_METRICS) expect(CATALOG[name]).toBeDefined();
  });

  test('every declared label is in the allowed list, so no entity id can become a label', () => {
    const allowed = new Set<string>(ALLOWED_LABELS);
    for (const [name, declaration] of Object.entries(CATALOG)) {
      for (const label of declaration.labels) {
        expect({ name, label: allowed.has(label) }).toEqual({ name, label: true });
      }
    }
  });

  test('the allowed label list is exactly the one the spec fixes', () => {
    expect([...ALLOWED_LABELS].sort()).toEqual(
      ['channel', 'failure_code', 'kind', 'reason', 'result', 'role', 'status'],
    );
  });
});

describe('Metrics exposes its instruments in Prometheus text format', () => {
  test('counters keep their labels and accumulate', async () => {
    const r = new Registry();
    const m = createMetrics(r);
    m.wagerTransactions.inc({ channel: 'http', kind: 'BET', status: 'PROCESSED', failure_code: '' });
    m.wagerTransactions.inc({ channel: 'http', kind: 'BET', status: 'PROCESSED', failure_code: '' });
    m.wagerTransactions.inc({ channel: 'http', kind: 'BET', status: 'REJECTED', failure_code: 'INSUFFICIENT_FUNDS' });
    const text = await r.metrics();
    expect(text).toContain('wager_transactions_total{channel="http",kind="BET",status="PROCESSED",failure_code=""} 2');
    expect(text).toContain(
      'wager_transactions_total{channel="http",kind="BET",status="REJECTED",failure_code="INSUFFICIENT_FUNDS"} 1',
    );
  });

  test('gauges report their last value', async () => {
    const r = new Registry();
    const m = createMetrics(r);
    m.outboxPendingEvents.set(4);
    m.outboxPendingEvents.set(7);
    expect(await r.metrics()).toContain('outbox_pending_events 7');
  });

  test('durations are histograms in seconds', async () => {
    const r = new Registry();
    const m = createMetrics(r);
    m.wagerProcessingDuration.observe({ channel: 'sqs', kind: 'WIN' }, 0.25);
    const text = await r.metrics();
    expect(text).toContain('# TYPE wager_processing_duration_seconds histogram');
    expect(text).toContain('wager_processing_duration_seconds_sum{channel="sqs",kind="WIN"} 0.25');
    expect(text).toContain('wager_processing_duration_seconds_count{channel="sqs",kind="WIN"} 1');
  });

  test('the exposition names every spec metric even before its first observation', async () => {
    const r = new Registry();
    createMetrics(r);
    const text = await r.metrics();
    for (const name of SPEC_METRICS) {
      expect(text).toMatch(new RegExp(`^# TYPE ${name} (counter|gauge|histogram)$`, 'm'));
    }
  });

  test('the shared registry carries the default process metrics', async () => {
    const text = await registry.metrics();
    expect(text).toContain('# TYPE process_cpu_user_seconds_total counter');
    expect(text).toContain('# TYPE process_resident_memory_bytes gauge');
  });

  test('default process metrics register once per registry, so a second app in the same process does not throw', async () => {
    const r = new Registry();
    registerDefaultMetrics(r);
    expect(() => registerDefaultMetrics(r)).not.toThrow();
    const text = await r.metrics();
    expect(text.match(/^# TYPE process_cpu_user_seconds_total /gm)).toHaveLength(1);
  });

  test('default process metrics are registered on a registry that does not hold them yet', async () => {
    const r = new Registry();
    registerDefaultMetrics(r);
    expect(await r.metrics()).toContain('# TYPE process_resident_memory_bytes gauge');
  });
});
