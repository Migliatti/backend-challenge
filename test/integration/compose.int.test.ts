import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface ComposeService {
  command?: string | string[];
  restart?: string;
  environment?: Record<string, string>;
  depends_on?: Record<string, { condition: string }>;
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
