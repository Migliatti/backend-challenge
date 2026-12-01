import { describe, expect, test } from 'bun:test';
import { openLoop, type Clock, type DispatchTick } from './schedule';

/** Virtual clock: `sleep` advances time instead of waiting. */
function fakeClock(start = 1000): Clock & { t: number } {
  const clock = {
    t: start,
    now() { return clock.t; },
    async sleep(ms: number) { clock.t += ms; },
  };
  return clock;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('openLoop (open-rate scheduling)', () => {
  test('dispatches rate * duration operations at fixed offsets from the start', async () => {
    const clock = fakeClock();
    const ticks: DispatchTick[] = [];
    const total = await openLoop({ rate: 10, durationMs: 1000, start: 1000, clock }, async (tick) => {
      ticks.push(tick);
    });
    expect(total).toBe(10);
    expect(ticks.map((t) => t.scheduledAt)).toEqual(Array.from({ length: 10 }, (_, i) => 1000 + i * 100));
    expect(ticks.every((t) => t.lateMs === 0)).toBe(true);
  });

  test('does not wait for earlier operations to finish (open loop, no coordinated omission)', async () => {
    const clock = fakeClock();
    const resolvers: Array<() => void> = [];
    const dispatched: number[] = [];
    const done = openLoop({ rate: 5, durationMs: 1000, start: 1000, clock }, (tick) => {
      dispatched.push(tick.index);
      return new Promise<void>((resolve) => resolvers.push(resolve)); // nothing completes yet
    });
    await flush();
    expect(dispatched).toEqual([0, 1, 2, 3, 4]); // all dispatched while none completed
    resolvers.forEach((r) => r());
    await done;
  });

  test('reports how late an operation was dispatched relative to its schedule', async () => {
    const clock = fakeClock();
    const ticks: DispatchTick[] = [];
    clock.t = 1000 + 250; // the client starts 250ms behind the schedule of op 0
    await openLoop({ rate: 10, durationMs: 400, start: 1000, clock }, async (tick) => {
      ticks.push(tick);
    });
    expect(ticks[0]?.lateMs).toBe(250);
    expect(ticks[0]?.scheduledAt).toBe(1000);
    expect(ticks[3]?.lateMs).toBe(0); // scheduled at 1300, after the clock catches up
  });

  test('a zero-length run dispatches nothing', async () => {
    const total = await openLoop({ rate: 10, durationMs: 0, start: 0, clock: fakeClock(0) }, async () => {
      throw new Error('must not be called');
    });
    expect(total).toBe(0);
  });
});
