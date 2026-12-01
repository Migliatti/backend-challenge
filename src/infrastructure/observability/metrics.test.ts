import { describe, expect, test } from 'bun:test';
import { Registry } from 'prom-client';
import { Metrics, registerDefaultMetrics, registry } from './metrics';

describe('Metrics exposes its instruments in Prometheus text format', () => {
  test('counters keep their labels and accumulate', async () => {
    const r = new Registry();
    const m = new Metrics(r);
    m.inc('wager_transactions_total', { status: 'PROCESSED' });
    m.inc('wager_transactions_total', { status: 'PROCESSED' });
    m.inc('wager_transactions_total', { status: 'REJECTED' });
    const text = await r.metrics();
    expect(text).toContain('wager_transactions_total{status="PROCESSED"} 2');
    expect(text).toContain('wager_transactions_total{status="REJECTED"} 1');
  });

  test('gauges report their last value', async () => {
    const r = new Registry();
    const m = new Metrics(r);
    m.set('outbox_pending', 4);
    m.set('outbox_pending', 7);
    expect(await r.metrics()).toContain('outbox_pending 7');
  });

  test('observations are exposed as a summary with sum and count', async () => {
    const r = new Registry();
    const m = new Metrics(r);
    m.observe('wager_processing_latency_ms', 10);
    m.observe('wager_processing_latency_ms', 5);
    const text = await r.metrics();
    expect(text).toContain('wager_processing_latency_ms_sum 15');
    expect(text).toContain('wager_processing_latency_ms_count 2');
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
