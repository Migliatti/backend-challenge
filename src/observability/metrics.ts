/**
 * Process-local operational metrics (counters, gauges, latency summaries).
 * Per-instance by design: an external scraper aggregates across instances.
 * Never used for correctness — only diagnostics.
 */
interface Summary { count: number; sum: number; max: number }

const key = (name: string, labels?: Record<string, string>) =>
  labels ? `${name}{${Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(',')}}` : name;

export class Metrics {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly histograms = new Map<string, Summary>();

  inc(name: string, labels?: Record<string, string>, by = 1): void {
    const k = key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }

  set(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  observe(name: string, value: number): void {
    const s = this.histograms.get(name) ?? { count: 0, sum: 0, max: 0 };
    s.count++;
    s.sum += value;
    s.max = Math.max(s.max, value);
    this.histograms.set(name, s);
  }

  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      histograms: Object.fromEntries(
        [...this.histograms].map(([k, s]) => [k, { ...s, avg: s.count ? s.sum / s.count : 0 }]),
      ),
    };
  }
}

export const metrics = new Metrics();

/** Lock/serialization conflicts reported by Postgres (lock_not_available, deadlock, serialization). */
export const isLockConflict = (err: unknown) =>
  /^(55P03|40P01|40001)$/.test((err as { code?: string })?.code ?? '');
