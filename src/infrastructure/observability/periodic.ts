/** How often gauges that mirror the database (outbox backlog, PENDING_REFERENCE count) are sampled. */
export const GAUGE_SAMPLE_MS = 1_000;

/**
 * Runs `task` every `everyMs` until the returned `stop` is awaited. A failed run is swallowed: the
 * gauge it samples keeps its last value until the next run succeeds. Runs never overlap.
 */
export function schedulePeriodic(task: () => Promise<unknown>, everyMs: number): () => Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<unknown> | undefined;
  let stopped = false;

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = task().catch(() => undefined).finally(schedule);
    }, everyMs);
  };

  running = task().catch(() => undefined).finally(schedule);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
