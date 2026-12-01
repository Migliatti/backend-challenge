import { collectDefaultMetrics, Counter, Gauge, Registry, Summary } from 'prom-client';

/**
 * Process-local operational metrics, backed by prom-client. Exposed in Prometheus
 * text format on `GET /metrics` (see MetricsController).
 * Per-instance by design: an external scraper aggregates across instances.
 * Never used for correctness — only diagnostics.
 */

const withDefaultMetrics = new WeakSet<Registry>();

/**
 * Adds the process metrics (CPU, memory, event loop...) to `target`. Idempotent per registry:
 * prom-client rejects a second registration of the same metric names, so two apps sharing a
 * registry in one process must not both register them.
 */
export function registerDefaultMetrics(target: Registry): void {
  if (withDefaultMetrics.has(target)) return;
  collectDefaultMetrics({ register: target });
  withDefaultMetrics.add(target);
}

/** This process's registry: not the prom-client global one, so it is owned by the app. */
export const registry = new Registry();
registerDefaultMetrics(registry);

export class Metrics {
  private readonly counters = new Map<string, Counter<string>>();
  private readonly gauges = new Map<string, Gauge<string>>();
  private readonly summaries = new Map<string, Summary<string>>();

  constructor(private readonly target: Registry) {}

  inc(name: string, labels?: Record<string, string>, by = 1): void {
    let counter = this.counters.get(name);
    if (!counter) {
      counter = new Counter({
        name,
        help: name,
        labelNames: Object.keys(labels ?? {}),
        registers: [this.target],
      });
      this.counters.set(name, counter);
    }
    counter.inc(labels ?? {}, by);
  }

  set(name: string, value: number): void {
    let gauge = this.gauges.get(name);
    if (!gauge) {
      gauge = new Gauge({ name, help: name, registers: [this.target] });
      this.gauges.set(name, gauge);
    }
    gauge.set(value);
  }

  observe(name: string, value: number): void {
    let summary = this.summaries.get(name);
    if (!summary) {
      summary = new Summary({ name, help: name, percentiles: [], registers: [this.target] });
      this.summaries.set(name, summary);
    }
    summary.observe(value);
  }
}

export const metrics = new Metrics(registry);

/** Lock/serialization conflicts reported by Postgres (lock_not_available, deadlock, serialization). */
export const isLockConflict = (err: unknown) =>
  /^(55P03|40P01|40001)$/.test((err as { code?: string })?.code ?? '');
