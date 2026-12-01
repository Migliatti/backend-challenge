import { describe, expect, test } from 'bun:test';
import { isLockConflict, LOCK_CONFLICT_CODES } from './sqlstate';

describe('PostgreSQL lock and serialization conflicts', () => {
  test('the shared table holds lock_not_available, deadlock_detected and serialization_failure', () => {
    expect([...LOCK_CONFLICT_CODES].sort()).toEqual(['40001', '40P01', '55P03']);
  });

  test('every code in the table is a lock conflict', () => {
    for (const code of LOCK_CONFLICT_CODES) expect(isLockConflict({ code })).toBe(true);
  });

  test('other SQLSTATEs, plain errors and unknown values are not lock conflicts', () => {
    expect(isLockConflict({ code: '23505' })).toBe(false); // unique_violation
    expect(isLockConflict({ code: '08006' })).toBe(false); // connection failure: transient, but not a lock
    expect(isLockConflict(new Error('boom'))).toBe(false);
    expect(isLockConflict(undefined)).toBe(false);
  });
});
