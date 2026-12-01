/** One scrape of Prometheus text: `name{labels}` -> value (see `scrapeMetrics` in test/harness.ts). */
export type MetricSamples = Map<string, number>;

/**
 * Gauges that the app computes from the database at scrape time (MetricsController). Every replica
 * reports the same database state, so they are read once instead of being summed.
 */
export const DATABASE_GAUGES: readonly string[] = ['outbox_lag_ms', 'outbox_pending'];

const nameOf = (key: string): string => key.split('{')[0]!;

/**
 * One view of the whole system from one scrape per replica (every role, not only the API).
 * Process counters are summed over the replicas, key by key. Database gauges take the first
 * replica's value: summing them would count the same backlog once per replica.
 */
export function aggregateReplicas(perReplica: readonly MetricSamples[]): MetricSamples {
  const out: MetricSamples = new Map();
  for (const samples of perReplica) {
    for (const [key, value] of samples) {
      if (DATABASE_GAUGES.includes(nameOf(key))) {
        if (!out.has(key)) out.set(key, value);
      } else {
        out.set(key, (out.get(key) ?? 0) + value);
      }
    }
  }
  return out;
}

/**
 * Change of each listed counter between two aggregated snapshots, per series. Series that did
 * not move are left out; a series absent from `before` counts from zero.
 */
export function counterDeltas(before: MetricSamples, after: MetricSamples, counters: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of after) {
    if (!counters.includes(nameOf(key))) continue;
    const delta = value - (before.get(key) ?? 0);
    if (delta !== 0) out[key] = delta;
  }
  return out;
}

const isSeriesOf = (key: string, name: string): boolean => key === name || key.startsWith(`${name}{`);

/** Sum of one metric over all its label sets; 0 when the metric has not been written yet. */
export function sumOf(samples: MetricSamples, name: string): number {
  let total = 0;
  for (const [key, value] of samples) if (isSeriesOf(key, name)) total += value;
  return total;
}

/** Breaks a metric down by one of its labels, e.g. `wager_transactions_total` by `status`. */
export function labelValues(samples: MetricSamples, name: string, label: string): Record<string, number> {
  const out: Record<string, number> = {};
  const needle = `${label}="`;
  for (const [key, value] of samples) {
    if (!isSeriesOf(key, name)) continue;
    const at = key.indexOf(needle);
    if (at < 0) continue;
    const rest = key.slice(at + needle.length);
    const v = rest.slice(0, rest.indexOf('"'));
    out[v] = (out[v] ?? 0) + value;
  }
  return out;
}
