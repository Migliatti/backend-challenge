import { beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { ROLES } from '../../src/config';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { spawnRole, type ProcessExit } from '../processes';
import { testConfig } from '../harness';

/**
 * Ticket 1.5: one codebase, the role is chosen by ROLE (ADR 0003). Every role is a
 * real `bun run src/main.ts` process against the real Postgres and LocalStack.
 * Worker roles expose health and metrics on OPS_PORT and never bind the public PORT.
 */
const isListening = async (port: number) => {
  try {
    await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
};

describe('every role boots to ready and exits cleanly on SIGTERM', () => {
  // The migrate service applies the schema in compose; the test stack needs it applied too.
  beforeAll(async () => {
    const orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
    await orm.getMigrator().up();
    await orm.close(true);
  });

  for (const role of ROLES) {
    test(`ROLE=${role}`, async () => {
      const replica = await spawnRole(role, testConfig());
      const { url, port, opsPort } = replica;
      let exit!: ProcessExit;
      try {
        const ready = await fetch(`${url}/health/ready`);
        expect(await ready.json()).toMatchObject({ status: 'ok', checks: { postgres: { state: 'up' }, sqs: { state: 'up' } } });
        expect((await fetch(`${url}/metrics`)).status).toBe(200);

        if (role === 'api') {
          // the public API serves business routes
          const wallet = await fetch(`${url}/wallets/${randomUUID()}`);
          expect(wallet.status).toBe(404);
          expect(await wallet.json()).toMatchObject({ message: 'Wallet not found' });
        } else {
          // worker roles never bind the public port and serve no business routes
          expect(await isListening(port)).toBe(false);
          const businessRoute = await fetch(`${url}/wallets/${randomUUID()}`);
          expect(await businessRoute.text()).toContain('Cannot GET');
          expect(opsPort).not.toBe(port);
        }
      } finally {
        exit = await replica.stop('SIGTERM');
      }

      // Nest's shutdown hooks re-raise SIGTERM after draining, so either a 0 exit or SIGTERM is a clean stop.
      expect(exit.exitCode === 0 || exit.signalCode === 'SIGTERM').toBe(true);
      expect(await replica.stderr()).not.toMatch(/error/i);
    }, 90_000);
  }
});
