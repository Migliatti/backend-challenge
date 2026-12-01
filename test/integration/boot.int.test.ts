import { describe, expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';

/**
 * Boots the real entrypoint (src/main.ts) as a separate process. An invalid
 * configuration must exit non-zero straight away, before listening on a port or
 * touching a dependency, and say which variable is wrong.
 */
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const BOOT_TIMEOUT_MS = 15_000;

async function boot(env: Record<string, string>): Promise<{ exitCode: number | null; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.execPath, 'run', MAIN], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    proc.exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), BOOT_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (timedOut) proc.kill();
  const stderr = await new Response(proc.stderr).text();
  return { exitCode: proc.exitCode, stderr, timedOut };
}

describe('boot refuses an invalid configuration', () => {
  test('an unknown ROLE exits non-zero at once and names ROLE', async () => {
    const result = await boot({ ROLE: 'worker', PORT: '0' });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('ROLE');
  });

  test('a non-PostgreSQL DATABASE_URL exits non-zero at once and names DATABASE_URL', async () => {
    const result = await boot({ DATABASE_URL: 'mysql://app:app@localhost:3306/wagering', PORT: '0' });
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('DATABASE_URL');
  });
});
