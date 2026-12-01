/** One scrape of Prometheus text: `name{labels}` -> value (see `scrapeMetrics` in test/harness.ts). */
export type MetricSamples = Map<string, number>;

/** Adds the samples of several instances key by key (each replica exports its own counters). */
export function mergeSamples(list: readonly MetricSamples[]): MetricSamples {
  const out: MetricSamples = new Map();
  for (const samples of list) {
    for (const [key, value] of samples) out.set(key, (out.get(key) ?? 0) + value);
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
