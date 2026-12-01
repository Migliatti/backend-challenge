import { afterEach, describe, expect, test } from 'bun:test';
import { spawnRole, spawnRoles, stopAll } from '../processes';
import { testConfig } from '../harness';

/**
 * Ticket 1.6: the multi-process helper starts N real `bun` processes of one role,
 * waits for them to be ready, and stops them with SIGTERM or SIGKILL. Later specs use
 * it to prove correctness with >= 3 instances and to crash processes mid-flight.
 */
afterEach(async () => {
  await stopAll('SIGKILL');
});

describe('multi-process helper', () => {
  test('3 processes of one role all reach ready on distinct ports and exit cleanly on SIGTERM', async () => {
    const cfg = testConfig();
    const replicas = await spawnRoles('outbox', 3, cfg);

    expect(replicas).toHaveLength(3);
    const ports = new Set(replicas.flatMap((r) => [r.port, r.opsPort]));
    expect(ports.size).toBe(6); // no port collides across instances

    for (const replica of replicas) {
      const ready = await fetch(`${replica.url}/health/ready`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: 'ok', checks: { postgres: { state: 'up' }, sqs: { state: 'up' } } });
    }

    const exits = await Promise.all(replicas.map((r) => r.stop('SIGTERM')));
    for (const [i, exit] of exits.entries()) {
      expect(exit.exitCode === 0 || exit.signalCode === 'SIGTERM').toBe(true);
      expect(await replicas[i]!.stderr()).not.toMatch(/error/i);
    }
  }, 120_000);

  test('a process stopped with SIGKILL is reported as killed by SIGKILL', async () => {
    const replica = await spawnRole('consumer', testConfig());

    const exit = await replica.stop('SIGKILL');

    expect(exit).toEqual({ exitCode: null, signalCode: 'SIGKILL' });
  }, 60_000);
});
