import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function compose(...args: string[]): void {
  // COMPOSE_PROJECT_NAME is inherited from scripts/test-int.sh, so only this run's containers are touched.
  const r = Bun.spawnSync(['docker', 'compose', '-f', 'compose.test.yml', ...args], {
    cwd: ROOT,
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (r.exitCode !== 0) throw new Error(`docker compose ${args.join(' ')}: ${r.stderr.toString()}`);
}

/** Real containers of the test stack (compose.test.yml). Tests use these to simulate outages, never mocks. */
export const stopService = (service: 'postgres' | 'localstack') => compose('stop', service);
export const startService = (service: 'postgres' | 'localstack') => compose('up', '-d', '--wait', service);
export const pauseService = (service: 'postgres' | 'localstack') => compose('pause', service);
export const unpauseService = (service: 'postgres' | 'localstack') => compose('unpause', service);

/** Retries `fn` until it returns a value (not undefined) or the timeout expires. */
export async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error('condition not met in time');
    await Bun.sleep(250);
  }
}

function reachable(host: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function hostPort(url: string, defaultPort: number): { host: string; port: number } {
  const u = new URL(url);
  return { host: u.hostname, port: Number(u.port || defaultPort) };
}

/**
 * Fails fast with an actionable message when Postgres or LocalStack are not
 * reachable, instead of letting every test die with a raw ECONNREFUSED.
 */
export async function ensureInfra(cfg: { databaseUrl: string; sqsEndpoint: string }): Promise<void> {
  const targets = [
    { name: 'Postgres', ...hostPort(cfg.databaseUrl, 5432) },
    { name: 'LocalStack (SQS)', ...hostPort(cfg.sqsEndpoint, 4566) },
  ];
  const down = [];
  for (const t of targets) if (!(await reachable(t.host, t.port))) down.push(`${t.name} at ${t.host}:${t.port}`);
  if (down.length > 0) {
    throw new Error(
      `Integration infra unreachable: ${down.join(', ')}.\n` +
        'Run the integration suite with `bun run test:int` (it starts postgres + localstack via docker compose), ' +
        'or `bun run test:unit` for unit tests only.',
    );
  }
}
