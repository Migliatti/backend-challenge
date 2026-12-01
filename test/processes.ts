import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Subprocess } from 'bun';
import type { AppConfig, Role } from '../src/config';

/**
 * Multi-process helper (ticket 1.6). Starts real `bun run src/main.ts` processes of a
 * role, waits for each to report ready, and stops them with SIGTERM or SIGKILL.
 * Every process gets its own PORT and OPS_PORT, and no port is handed out twice within
 * one test process, so N instances never collide.
 */
export const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const READY_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;

export type StopSignal = 'SIGTERM' | 'SIGKILL';

export interface ProcessExit {
  exitCode: number | null;
  /** Signal that ended the process, e.g. `SIGKILL`; null when it exited on its own. */
  signalCode: string | null;
}

export interface RoleProcess {
  readonly role: Role;
  readonly proc: Subprocess;
  /** Public HTTP port. Only the `api` role binds it. */
  readonly port: number;
  /** Health and metrics port of worker roles. */
  readonly opsPort: number;
  /** Base URL serving /health/* and /metrics: PORT for `api`, OPS_PORT for worker roles. */
  readonly url: string;
  /** Sends `signal`, waits for the process to exit, and returns how it exited. */
  stop(signal?: StopSignal, timeoutMs?: number): Promise<ProcessExit>;
  /** Everything the process wrote to stdout (its JSON log lines). Resolves once the process has exited. */
  stdout(): Promise<string>;
  /** Everything the process wrote to stderr. Resolves once the process has exited. */
  stderr(): Promise<string>;
}

const claimed = new Set<number>();
const running = new Set<RoleProcess>();

/** Asks the OS for a free port that this test process has not handed out before. */
export async function claimPort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        server.close(() => resolve(port));
      });
    });
    if (!claimed.has(port)) {
      claimed.add(port);
      return port;
    }
  }
}

/** Connection env (the same variables the app reads at boot) derived from a config. */
export function connectionEnv(config: AppConfig): Record<string, string> {
  return {
    DATABASE_URL: config.databaseUrl,
    SQS_ENDPOINT: config.sqsEndpoint,
    SQS_QUEUE_NAME: config.sqsQueueName,
    SQS_DLQ_NAME: config.sqsDlqName,
  };
}

async function waitReady(url: string, proc: Subprocess): Promise<void> {
  const until = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`process exited before ready (code ${proc.exitCode}, signal ${proc.signalCode})`);
    }
    try {
      if ((await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(2000) })).status === 200) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > until) throw new Error(`${url} never became ready`);
    await Bun.sleep(200);
  }
}

/**
 * Starts one real process of `role` and resolves once `GET /health/ready` returns 200.
 * `extraEnv` overrides the connection env; ROLE, PORT and OPS_PORT are always set here.
 */
export async function spawnRole(role: Role, config: AppConfig, extraEnv: Record<string, string> = {}): Promise<RoleProcess> {
  const port = await claimPort();
  const opsPort = await claimPort();
  const proc = Bun.spawn([process.execPath, 'run', MAIN], {
    env: {
      ...process.env,
      ...connectionEnv(config),
      ...extraEnv,
      ROLE: role,
      PORT: String(port),
      OPS_PORT: String(opsPort),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // Reading both streams from the start keeps a chatty process from blocking on a full pipe.
  const stdoutText = new Response(proc.stdout).text();
  const stderrText = new Response(proc.stderr).text();
  const url = `http://127.0.0.1:${role === 'api' ? port : opsPort}`;

  const handle: RoleProcess = {
    role,
    proc,
    port,
    opsPort,
    url,
    async stop(signal: StopSignal = 'SIGTERM', timeoutMs = EXIT_TIMEOUT_MS): Promise<ProcessExit> {
      running.delete(handle);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
      const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(timeoutMs).then(() => false)]);
      if (!exited) {
        proc.kill('SIGKILL');
        await proc.exited;
        throw new Error(`${role} did not exit within ${timeoutMs}ms of ${signal}`);
      }
      return { exitCode: proc.exitCode, signalCode: proc.signalCode === null ? null : String(proc.signalCode) };
    },
    stdout: () => stdoutText,
    stderr: () => stderrText,
  };

  try {
    await waitReady(url, proc);
  } catch (error) {
    running.delete(handle);
    proc.kill('SIGKILL');
    await proc.exited;
    throw error;
  }
  running.add(handle);
  return handle;
}

/**
 * Starts `count` processes of one role concurrently and resolves once all of them are
 * ready. If any fails to start, the ones already started are killed before rethrowing.
 */
export async function spawnRoles(
  role: Role,
  count: number,
  config: AppConfig,
  extraEnv: Record<string, string> = {},
): Promise<RoleProcess[]> {
  const settled = await Promise.allSettled(Array.from({ length: count }, () => spawnRole(role, config, extraEnv)));
  const failure = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failure) {
    await Promise.all(
      settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value.stop('SIGKILL')] : [])),
    );
    throw failure.reason;
  }
  return settled.map((s) => (s as PromiseFulfilledResult<RoleProcess>).value);
}

/** Stops every process still running under this helper. Call from afterEach. */
export async function stopAll(signal: StopSignal = 'SIGKILL'): Promise<void> {
  await Promise.all([...running].map((p) => p.stop(signal)));
}
