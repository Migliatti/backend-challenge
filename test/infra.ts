import { connect } from 'node:net';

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
