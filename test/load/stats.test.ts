import { describe, expect, test } from 'bun:test';
import { summarize } from './stats';
import { classify, OUTCOMES } from './outcome';
import { labelValues, mergeSamples, sumOf } from './metrics';

describe('summarize (nearest-rank percentiles)', () => {
  test('returns null for no samples', () => {
    expect(summarize([])).toBeNull();
  });

  test('percentiles use the nearest-rank method on sorted samples', () => {
    const s = summarize(Array.from({ length: 100 }, (_, i) => i + 1)); // 1..100
    expect(s).toMatchObject({ count: 100, p50: 50, p95: 95, p99: 99, max: 100, mean: 50.5 });
  });

  test('a single sample is every percentile', () => {
    expect(summarize([7])).toMatchObject({ count: 1, p50: 7, p95: 7, p99: 7, max: 7, mean: 7 });
  });

  test('does not depend on input order', () => {
    expect(summarize([3, 1, 2])).toEqual(summarize([1, 2, 3]));
  });
});

describe('classify (outcome class per HTTP status)', () => {
  test('maps the README status taxonomy to load outcome classes', () => {
    expect(classify(200)).toBe('ok');
    expect(classify(202)).toBe('ok');
    expect(classify(422)).toBe('business');
    expect(classify(409)).toBe('conflict');
    expect(classify(503)).toBe('transient');
    expect(classify(500)).toBe('server');
    expect(classify(null)).toBe('network');
  });

  test('anything else is unexpected for a generator that only sends valid requests', () => {
    expect(classify(400)).toBe('unexpected');
    expect(classify(404)).toBe('unexpected');
    expect(classify(302)).toBe('unexpected');
  });

  test('every class is listed once', () => {
    expect(new Set(OUTCOMES).size).toBe(OUTCOMES.length);
  });
});

describe('metric samples (/metrics text parsed into name{labels} -> value)', () => {
  const replicaA = new Map([
    ['wager_transactions_total{status="PROCESSED"}', 10],
    ['wager_transactions_total{status="REJECTED"}', 2],
    ['wager_processing_latency_ms_sum', 100],
    ['wager_processing_latency_ms_count', 4],
  ]);
  const replicaB = new Map([
    ['wager_transactions_total{status="PROCESSED"}', 5],
    ['wager_processing_latency_ms_sum', 50],
  ]);

  test('mergeSamples adds equal keys across replicas', () => {
    const merged = mergeSamples([replicaA, replicaB]);
    expect(merged.get('wager_transactions_total{status="PROCESSED"}')).toBe(15);
    expect(merged.get('wager_transactions_total{status="REJECTED"}')).toBe(2);
    expect(merged.get('wager_processing_latency_ms_sum')).toBe(150);
  });

  test('sumOf adds a metric over all its label sets, and treats a missing metric as 0', () => {
    const merged = mergeSamples([replicaA, replicaB]);
    expect(sumOf(merged, 'wager_transactions_total')).toBe(17);
    expect(sumOf(merged, 'wager_lock_conflicts_total')).toBe(0);
    // Only exact names and labelled series match: the _sum/_count series are different metrics.
    expect(sumOf(merged, 'wager_processing_latency_ms')).toBe(0);
  });

  test('labelValues breaks a metric down by one label', () => {
    expect(labelValues(mergeSamples([replicaA, replicaB]), 'wager_transactions_total', 'status')).toEqual({
      PROCESSED: 15,
      REJECTED: 2,
    });
  });
});
