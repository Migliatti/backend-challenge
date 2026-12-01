import { beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MikroORM } from '@mikro-orm/postgresql';
import { ROLES, type Role } from '../../src/config';
import { ormConfig } from '../../src/infrastructure/database/mikro-orm.config';
import { testConfig } from '../harness';

/**
 * Ticket 1.5: one codebase, the role is chosen by ROLE (ADR 0003). Every role is a
 * real `bun run src/main.ts` process against the real Postgres and LocalStack.
 * Worker roles expose health and metrics on OPS_PORT and never bind the public PORT.
 */
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const READY_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

const isListening = async (port: number) => {
  try {
    await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
};

async function waitReady(url: string): Promise<void> {
  const until = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    try {
      if ((await fetch(`${url}/health/ready`)).status === 200) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > until) throw new Error(`${url} never became ready`);
    await Bun.sleep(200);
  }
}

async function bootRole(role: Role) {
  const cfg = testConfig();
  const port = await freePort();
  const opsPort = await freePort();
  const proc = Bun.spawn([process.execPath, 'run', MAIN], {
    env: {
      ...process.env,
      ROLE: role,
      PORT: String(port),
      OPS_PORT: String(opsPort),
      DATABASE_URL: cfg.databaseUrl,
      SQS_ENDPOINT: cfg.sqsEndpoint,
      SQS_QUEUE_NAME: cfg.sqsQueueName,
      SQS_DLQ_NAME: cfg.sqsDlqName,
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  // api serves on PORT; every worker role serves its health and metrics on OPS_PORT.
  const servingPort = role === 'api' ? port : opsPort;
  return { proc, port, opsPort, servingUrl: `http://127.0.0.1:${servingPort}` };
}

describe('every role boots to ready and exits cleanly on SIGTERM', () => {
  // The migrate service applies the schema in compose; the test stack needs it applied too.
  beforeAll(async () => {
    const orm = await MikroORM.init({ ...ormConfig(testConfig().databaseUrl), connect: true });
    await orm.getMigrator().up();
    await orm.close(true);
  });

  for (const role of ROLES) {
    test(`ROLE=${role}`, async () => {
      const { proc, port, opsPort, servingUrl } = await bootRole(role);
      try {
        await waitReady(servingUrl);
        const ready = await fetch(`${servingUrl}/health/ready`);
        expect(await ready.json()).toMatchObject({ status: 'ok', checks: { postgres: 'up', sqs: 'up' } });
        expect((await fetch(`${servingUrl}/metrics`)).status).toBe(200);

        if (role === 'api') {
          // the public API serves business routes
          const wallet = await fetch(`${servingUrl}/wallets/${randomUUID()}`);
          expect(wallet.status).toBe(404);
          expect(await wallet.json()).toMatchObject({ message: 'Wallet not found' });
        } else {
          // worker roles never bind the public port and serve no business routes
          expect(await isListening(port)).toBe(false);
          const businessRoute = await fetch(`${servingUrl}/wallets/${randomUUID()}`);
          expect(await businessRoute.text()).toContain('Cannot GET');
          expect(opsPort).not.toBe(port);
        }
      } finally {
        proc.kill('SIGTERM');
      }

      const exited = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(EXIT_TIMEOUT_MS).then(() => false),
      ]);
      const stderr = await new Response(proc.stderr).text();
      expect(exited).toBe(true);
      // Nest's shutdown hooks re-raise SIGTERM after draining, so either a 0 exit or SIGTERM is a clean stop.
      expect(proc.exitCode === 0 || proc.signalCode === 'SIGTERM').toBe(true);
      expect(stderr).not.toMatch(/error/i);
    }, 90_000);
  }
});
