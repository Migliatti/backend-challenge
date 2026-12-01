import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { eventually } from '../infra';

/**
 * Ticket 52 (seam 3): the commands the README documents are executed, not only read.
 * A documented command that stops working (stack does not come up, migration fails,
 * a suite fails) makes this file fail. Each command must also be documented in README.md
 * verbatim, so the test cannot drift away from what the README promises.
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const README = await Bun.file(`${ROOT}README.md`).text();

/** Command lines (comments stripped) from every ```bash block of the README. */
function documentedCommands(): string[] {
  const blocks = [...README.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
  return blocks
    .flatMap((block) => block.split('\n'))
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => line.replace(/\s+#.*$/, '').trim());
}

function assertDocumented(command: string): void {
  if (!documentedCommands().some((line) => line.includes(command))) {
    throw new Error(`README.md does not document the command: ${command}`);
  }
}

/** Runs a README command through the shell, from the repo root, and returns its exit code and output. */
async function run(command: string, env: Record<string, string> = {}) {
  assertDocumented(command);
  const proc = Bun.spawn(['sh', '-c', command], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, output: stdout + stderr };
}

// A stack of its own: distinct project and host ports, so it never collides with the test stack or a dev stack.
const SMOKE_STACK = {
  COMPOSE_PROJECT_NAME: 'wagering-readme-smoke',
  POSTGRES_PORT: '25433',
  LOCALSTACK_PORT: '24567',
};

// Stack teardown and the stack test itself take longer than Bun's 5s default for tests and hooks.
setDefaultTimeout(600_000);

afterAll(async () => {
  const down = Bun.spawn(['docker', 'compose', 'down', '-v', '--remove-orphans'], {
    cwd: ROOT,
    env: { ...process.env, ...SMOKE_STACK },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await down.exited;
});

describe('README smoke (documented commands)', () => {
  test('CHALLENGE.md keeps the original statement and the README links to it', async () => {
    expect(README.includes('(CHALLENGE.md)')).toBe(true);
    const challenge = await Bun.file(`${ROOT}CHALLENGE.md`).text();
    expect(challenge.startsWith('# Technical Challenge')).toBe(true);
    expect(challenge).toContain('## 14. Avaliação');
    expect(challenge).toContain('Teste de carga também conta como diferencial.');
  });

  test('subir stack: `docker compose up -d --build` brings the API to ready (health/ready 200)', async () => {
    const up = await run('docker compose up -d --build', SMOKE_STACK);
    expect(up.exitCode, up.output).toBe(0);

    const base = await eventually(async () => {
      const port = await run('docker compose port app 3000', SMOKE_STACK);
      if (port.exitCode !== 0) return undefined;
      const url = `http://127.0.0.1:${port.output.trim().split(':').pop()}`;
      const ready = await fetch(`${url}/health/ready`).catch(() => undefined);
      return ready?.status === 200 ? url : undefined;
    }, 300_000);

    const live = await fetch(`${base}/health/live`);
    expect(live.status).toBe(200);
  }, 600_000);

  test('migrar: `bun run migration:up` applies the migrations to the test database', async () => {
    const migrated = await run('bun run migration:up');
    expect(migrated.exitCode, migrated.output).toBe(0);
  }, 120_000);

  test('rodar uma suíte: `bun run test:unit` passes', async () => {
    const suite = await run('bun run test:unit');
    expect(suite.exitCode, suite.output).toBe(0);
  }, 300_000);
});
