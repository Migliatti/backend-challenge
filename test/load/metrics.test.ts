import { describe, expect, test } from 'bun:test';
import { aggregateReplicas, counterDeltas, labelValues, sumOf, type MetricSamples } from './metrics';

const scrape = (entries: Record<string, number>): MetricSamples => new Map(Object.entries(entries));

describe('aggregateReplicas', () => {
  test('process counters are summed over every replica, labels kept apart', () => {
    const merged = aggregateReplicas([
      scrape({ 'wager_transactions_total{status="PROCESSED"}': 10, sqs_dlq_total: 1 }),
      scrape({ 'wager_transactions_total{status="PROCESSED"}': 5, 'wager_transactions_total{status="REJECTED"}': 2 }),
      scrape({ outbox_published_total: 7 }),
    ]);
    expect(merged.get('wager_transactions_total{status="PROCESSED"}')).toBe(15);
    expect(merged.get('wager_transactions_total{status="REJECTED"}')).toBe(2);
    expect(merged.get('sqs_dlq_total')).toBe(1);
    expect(merged.get('outbox_published_total')).toBe(7);
  });

  test('database gauges are read once: every replica reports the same outbox backlog', () => {
    const merged = aggregateReplicas([
      scrape({ outbox_lag_ms: 800, outbox_pending: 40 }),
      scrape({ outbox_lag_ms: 800, outbox_pending: 40 }),
      scrape({ outbox_lag_ms: 800, outbox_pending: 40 }),
    ]);
    expect(merged.get('outbox_lag_ms')).toBe(800);
    expect(merged.get('outbox_pending')).toBe(40);
  });
});

describe('counterDeltas', () => {
  test('reports the change of each listed counter over the window, and nothing unchanged', () => {
    const before = aggregateReplicas([scrape({ wager_lock_conflicts_total: 3, wager_duplicates_total: 9 })]);
    const after = aggregateReplicas([
      scrape({ wager_lock_conflicts_total: 5, wager_duplicates_total: 9 }),
      scrape({ wager_lock_conflicts_total: 4 }),
    ]);
    expect(counterDeltas(before, after, ['wager_lock_conflicts_total', 'wager_duplicates_total'])).toEqual({
      wager_lock_conflicts_total: 6,
    });
  });

  test('counters that are not listed are ignored, even when they move', () => {
    const before = scrape({ process_cpu_seconds_total: 1, wager_errors_total: 0 });
    const after = scrape({ process_cpu_seconds_total: 9, wager_errors_total: 2 });
    expect(counterDeltas(before, after, ['wager_errors_total'])).toEqual({ wager_errors_total: 2 });
  });

  test('a series that first appears inside the window counts from zero', () => {
    const before = scrape({});
    const after = scrape({ 'sqs_retries_total{reason="x"}': 4 });
    expect(counterDeltas(before, after, ['sqs_retries_total'])).toEqual({ 'sqs_retries_total{reason="x"}': 4 });
  });
});

describe('sumOf and labelValues', () => {
  test('sumOf adds every label set of one metric and ignores names that only share a prefix', () => {
    const s = scrape({ wager_errors_total: 1, 'wager_errors_total{kind="BET"}': 2, wager_errors_total_extra: 100 });
    expect(sumOf(s, 'wager_errors_total')).toBe(3);
  });

  test('labelValues breaks a metric down by one label', () => {
    const s = scrape({ 'wager_transactions_total{status="PROCESSED"}': 4, 'wager_transactions_total{status="REJECTED"}': 1 });
    expect(labelValues(s, 'wager_transactions_total', 'status')).toEqual({ PROCESSED: 4, REJECTED: 1 });
  });
});
