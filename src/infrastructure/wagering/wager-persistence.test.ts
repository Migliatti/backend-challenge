import { describe, expect, test } from 'bun:test';
import { setLockTimeout, type Run } from './wager-persistence';

const recorder = () => {
  const statements: string[] = [];
  const run: Run = async (q) => {
    statements.push(q);
    return [];
  };
  return { run, statements };
};

describe('setLockTimeout', () => {
  test('applies a positive whole number of milliseconds as SET LOCAL', async () => {
    const { run, statements } = recorder();
    await setLockTimeout(run, 5000);
    expect(statements).toEqual(["set local lock_timeout = '5000ms'"]);
  });

  test.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['zero (PostgreSQL reads 0 as no timeout)', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['beyond the safe integer range', 2 ** 53],
    ['a non-number', '5000' as unknown as number],
  ])('rejects %s without touching the database', async (_label, ms) => {
    const { run, statements } = recorder();
    await expect(setLockTimeout(run, ms)).rejects.toThrow(RangeError);
    expect(statements).toEqual([]);
  });
});
