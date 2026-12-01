/** Monotonic time source and sleep. The runner passes `performance.now` and `Bun.sleep`; tests pass a fake. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface DispatchTick {
  index: number;
  /** When the operation was due, on the clock's timeline. Latency is measured from here. */
  scheduledAt: number;
  /** How late the client itself dispatched it (client saturation, not server time). */
  lateMs: number;
}

export interface OpenLoopOptions {
  /** Target operations per second. */
  rate: number;
  durationMs: number;
  start: number;
  clock: Clock;
}

/**
 * Open-rate scheduling: operation i is due at `start + i / rate`, whether or not earlier
 * operations have completed. `fire` is called at the due time and its promise is not awaited
 * before the next dispatch, so a slow server cannot slow the offered load down (no coordinated
 * omission). Resolves when every dispatched operation has settled; returns how many were due.
 */
export async function openLoop(
  { rate, durationMs, start, clock }: OpenLoopOptions,
  fire: (tick: DispatchTick) => Promise<void>,
): Promise<number> {
  const interval = 1000 / rate;
  const total = Math.ceil(durationMs / interval);
  const inFlight: Promise<void>[] = [];
  for (let index = 0; index < total; index++) {
    const scheduledAt = start + index * interval;
    const wait = scheduledAt - clock.now();
    if (wait > 0) await clock.sleep(wait);
    const lateMs = Math.max(0, clock.now() - scheduledAt);
    inFlight.push(fire({ index, scheduledAt, lateMs }));
  }
  await Promise.allSettled(inFlight);
  return total;
}
