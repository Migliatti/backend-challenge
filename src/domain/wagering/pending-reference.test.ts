import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_PENDING_REFERENCE_POLICY, firstRetryAt, nextPendingReferenceAttempt, type PendingReferencePolicy,
} from './pending-reference';

const t0 = new Date('2026-01-01T00:00:00Z');
const plus = (ms: number) => new Date(t0.getTime() + ms);
const D = DEFAULT_PENDING_REFERENCE_POLICY;

describe('default policy (README 7.1)', () => {
  test('backs off from 1s by a factor of 2, capped at 60s, gives up after 10 attempts or 15 minutes', () => {
    expect(D).toEqual({ baseDelayMs: 1000, factor: 2, maxDelayMs: 60_000, maxAttempts: 10, ttlMs: 15 * 60_000 });
  });
});

describe('nextPendingReferenceAttempt', () => {
  test('first retry after base delay, then grows by the factor', () => {
    expect(nextPendingReferenceAttempt({ attempts: 0, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(1000) });
    expect(nextPendingReferenceAttempt({ attempts: 3, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(8000) });
  });

  test('delay is capped at maxDelayMs', () => {
    expect(nextPendingReferenceAttempt({ attempts: 9, pendingSince: t0, now: t0 })).toEqual({ retryAt: plus(60_000) });
  });

  test('retries while fewer than maxAttempts lookups have failed, and gives up at maxAttempts', () => {
    expect(nextPendingReferenceAttempt({ attempts: D.maxAttempts - 1, pendingSince: t0, now: t0 }))
      .toEqual({ retryAt: plus(60_000) });
    expect(nextPendingReferenceAttempt({ attempts: D.maxAttempts, pendingSince: t0, now: t0 })).toEqual({ giveUp: true });
  });

  test('gives up once TTL elapsed since the transaction became pending, and not before', () => {
    expect(nextPendingReferenceAttempt({ attempts: 1, pendingSince: t0, now: plus(D.ttlMs) })).toEqual({ giveUp: true });
    const justBefore = plus(D.ttlMs - 1);
    expect(nextPendingReferenceAttempt({ attempts: 1, pendingSince: t0, now: justBefore }))
      .toEqual({ retryAt: new Date(justBefore.getTime() + 2000) });
  });

  test('every limit of a configured policy is honoured', () => {
    const policy: PendingReferencePolicy = { baseDelayMs: 100, factor: 3, maxDelayMs: 500, maxAttempts: 4, ttlMs: 10_000 };
    expect(nextPendingReferenceAttempt({ attempts: 0, pendingSince: t0, now: t0 }, policy)).toEqual({ retryAt: plus(100) });
    expect(nextPendingReferenceAttempt({ attempts: 2, pendingSince: t0, now: t0 }, policy)).toEqual({ retryAt: plus(500) });
    expect(nextPendingReferenceAttempt({ attempts: 4, pendingSince: t0, now: t0 }, policy)).toEqual({ giveUp: true });
    expect(nextPendingReferenceAttempt({ attempts: 1, pendingSince: t0, now: plus(10_000) }, policy)).toEqual({ giveUp: true });
  });

  test('a factor of 1 keeps the delay constant', () => {
    const policy: PendingReferencePolicy = { ...D, factor: 1, baseDelayMs: 250 };
    expect(nextPendingReferenceAttempt({ attempts: 7, pendingSince: t0, now: t0 }, policy)).toEqual({ retryAt: plus(250) });
  });
});

describe('firstRetryAt', () => {
  test('a transaction that just became PENDING_REFERENCE is first retried one base delay later', () => {
    expect(firstRetryAt(t0, D)).toEqual(plus(1000));
  });

  test('the first retry follows the configured base delay', () => {
    expect(firstRetryAt(t0, { ...D, baseDelayMs: 250 })).toEqual(plus(250));
  });

  test('the first retry never waits longer than the backoff cap', () => {
    expect(firstRetryAt(t0, { ...D, baseDelayMs: 5000, maxDelayMs: 2000 })).toEqual(plus(2000));
  });
});
