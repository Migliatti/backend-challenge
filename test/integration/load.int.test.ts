import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { testConfig } from '../harness';
import { parseLoadOptions } from '../load/options';
import { runLoad } from '../load/run';

/**
 * Smoke profile of the load test (`bun run test:load --smoke`): every scenario for a few seconds
 * against the real stack and real role processes. It measures nothing; it guards the load tool
 * against changes in the other specs. The seed is random so the run never collides with data
 * written by other tests in the same database.
 */
describe('load test (smoke profile)', () => {
  test('runs every scenario, holds every invariant and writes a report', async () => {
    const options = parseLoadOptions(['--smoke', `--seed=smoke-${randomUUID()}`, '--report-dir=reports/load-smoke']);
    const result = await runLoad(testConfig(), options);
    expect(result.checks.filter((c) => !c.passed)).toEqual([]);
    expect(existsSync(result.reportPath)).toBe(true);
  }, 900_000);
});
