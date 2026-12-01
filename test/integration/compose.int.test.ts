import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface ComposeService {
  command?: string | string[];
  restart?: string;
  environment?: Record<string, string>;
  depends_on?: Record<string, { condition: string }>;
  ports?: unknown[];
  container_name?: string;
  healthcheck?: unknown;
}

const root = fileURLToPath(new URL('../..', import.meta.url));

// The resolved compose model, as `docker compose config` sees it (defaults and
// env interpolation applied). This is the contract the stack starts from.
const model = JSON.parse(
  execFileSync('docker', ['compose', '-f', 'docker-compose.yml', 'config', '--format', 'json'], {
    cwd: root,
    encoding: 'utf8',
  }),
) as { services: Record<string, ComposeService> };

const commandOf = (service: ComposeService): string =>
  Array.isArray(service.command) ? service.command.join(' ') : (service.command ?? '');

test('a one-shot migrate service applies migrations and exits', () => {
  const migrate = model.services.migrate;
  expect(migrate).toBeDefined();
  expect(commandOf(migrate!)).toBe('bun run migration:up');
  expect(migrate!.restart ?? 'no').toBe('no');
});

test('the migrate service reaches the same database as the app', () => {
  expect(model.services.migrate!.environment!.DATABASE_URL).toBe(model.services.app!.environment!.DATABASE_URL);
});

test('app starts only after migrate completed successfully and postgres is healthy', () => {
  const dependsOn = model.services.app!.depends_on!;
  expect(dependsOn.migrate?.condition).toBe('service_completed_successfully');
  expect(dependsOn.postgres?.condition).toBe('service_healthy');
});

test('the app image no longer migrates on boot, so replicas never race on the schema', () => {
  const dockerfile = readFileSync(`${root}/Dockerfile`, 'utf8');
  expect(dockerfile).not.toContain('migration:up');
});

// Ticket 1.5: every role is a service of the same image, scalable with `--scale`.
const WORKER_ROLES = ['consumer', 'outbox', 'pending-worker'] as const;

test('each worker role is its own service selected by ROLE', () => {
  for (const role of WORKER_ROLES) {
    const service = model.services[role];
    expect(service).toBeDefined();
    expect(service!.environment!.ROLE).toBe(role);
  }
  expect(model.services.app!.environment?.ROLE ?? 'api').toBe('api');
});

test('worker roles publish no host ports and fix no container name, so replicas never collide', () => {
  for (const role of WORKER_ROLES) {
    const service = model.services[role]!;
    expect(service.ports ?? []).toEqual([]);
    expect(service.container_name).toBeUndefined();
  }
});

test('worker roles start after the schema is migrated and their dependencies are healthy', () => {
  for (const role of WORKER_ROLES) {
    const dependsOn = model.services[role]!.depends_on!;
    expect(dependsOn.migrate?.condition).toBe('service_completed_successfully');
    expect(dependsOn.postgres?.condition).toBe('service_healthy');
    expect(dependsOn.localstack?.condition).toBe('service_healthy');
  }
});

test('the image runs the entrypoint directly, so SIGTERM reaches the app as PID 1 and it exits cleanly', () => {
  const dockerfile = readFileSync(`${root}/Dockerfile`, 'utf8');
  expect(dockerfile).toContain('CMD ["bun", "src/main.ts"]');
});

test('worker roles expose health on OPS_PORT inside the container, and the probe checks it', () => {
  for (const role of WORKER_ROLES) {
    const service = model.services[role]!;
    expect(service.environment!.OPS_PORT).toBeDefined();
    expect(JSON.stringify(service.healthcheck)).toContain('/health/ready');
  }
});

// Review item 3: the probe gates on readiness (PostgreSQL and SQS reachable), not mere liveness.
// Each readiness dependency check may take up to READY_TIMEOUT_MS (default 3000ms), so the probe's own
// timeout must cover that budget, or a slow dependency would mark a healthy worker unhealthy.
test('worker health probes use readiness with a timeout that covers the readiness check budget', () => {
  for (const role of WORKER_ROLES) {
    const healthcheck = model.services[role]!.healthcheck as { timeout: string; start_period: string };
    expect(healthcheck.timeout).toMatch(/^\d+s$/);
    expect(Number(healthcheck.timeout.slice(0, -1))).toBeGreaterThan(3);
    expect(healthcheck.start_period).toMatch(/^\d+s$/);
  }
});

// Review item 1: the api role scales like the workers, so it may not pin a host port
// (a fixed `published` port makes every replica after the first fail to bind).
test('the api role publishes no fixed host port and fixes no container name, so `--scale app=3` does not collide', () => {
  const app = model.services.app!;
  const fixedHostPorts = ((app.ports ?? []) as { published?: string }[]).filter((p) => p.published !== undefined);
  expect(fixedHostPorts).toEqual([]);
  expect(app.container_name).toBeUndefined();
});
