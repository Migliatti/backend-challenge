import { describe, expect, test } from 'bun:test';
import { firstRetryAt, nextPendingReferenceAttempt, PENDING_REFERENCE_POLICY } from './pending-reference';

const t0 = new Date('2026-01-01T00:00:00Z');
const plus = (ms: number) => new Date(t0.getTime() + ms);

describe('nextPendingReferenceAttempt', () => {
  test('first retry after base delay, then doubles', () => {
    expect(nextPendingReferenceAttempt({ attempts: 0, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(1000) });
    expect(nextPendingReferenceAttempt({ attempts: 3, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(8000) });
  });
  test('delay is capped', () => {
    expect(nextPendingReferenceAttempt({ attempts: 9, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(60_000) });
  });
  test('gives up after max attempts', () => {
    expect(nextPendingReferenceAttempt({ attempts: PENDING_REFERENCE_POLICY.maxAttempts, pendingSince: t0, now: t0 }))
      .toEqual({ giveUp: true });
  });
  test('gives up once TTL elapsed since the transaction became pending', () => {
    expect(nextPendingReferenceAttempt({ attempts: 1, pendingSince: t0, now: plus(PENDING_REFERENCE_POLICY.ttlMs) }))
      .toEqual({ giveUp: true });
  });
});

describe('firstRetryAt', () => {
  test('a transaction that just became PENDING_REFERENCE is first retried one base delay later', () => {
    expect(firstRetryAt(t0)).toEqual(plus(1000));
  });
});
