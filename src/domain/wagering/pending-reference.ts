/**
 * Retry policy for PENDING_REFERENCE transactions (README 7.1).
 *
 * After `n` failed lookups of the reference, the next lookup comes `baseDelayMs * factor^n` later,
 * capped at `maxDelayMs`. A transaction gives up after `maxAttempts` failed lookups or once `ttlMs`
 * has elapsed since it became pending, whichever comes first. `reference_attempts` counts the worker's
 * failed lookups; the submission that found the reference missing is not one of them.
 *
 * Every limit is configurable per environment (PENDING_REFERENCE_* in src/config.ts). The defaults
 * come from out-of-order delivery between a BET and its REFUND/ROLLBACK, which is normally a matter of
 * seconds: with the defaults the ten lookups span about five minutes (1s, 2s, 4s ... 60s, 60s ...),
 * and the 15 min TTL bounds how long the provider waits for a final answer. After that the reference is
 * treated as non-existent and the reversal is REJECTED with REFERENCE_NOT_FOUND (the provider may resend).
 */
export interface PendingReferencePolicy {
  readonly baseDelayMs: number;
  readonly factor: number;
  readonly maxDelayMs: number;
  readonly maxAttempts: number;
  readonly ttlMs: number;
}

export const DEFAULT_PENDING_REFERENCE_POLICY: PendingReferencePolicy = Object.freeze({
  baseDelayMs: 1000,
  factor: 2,
  maxDelayMs: 60_000,
  maxAttempts: 10,
  ttlMs: 15 * 60_000,
});

export type PendingReferenceDecision = { retryAt: Date } | { giveUp: true };

/** `attempts` = failed reference lookups so far (0 right after the submission that found it missing). */
export function nextPendingReferenceAttempt(p: {
  attempts: number;
  pendingSince: Date;
  now: Date;
}, policy: PendingReferencePolicy = DEFAULT_PENDING_REFERENCE_POLICY): PendingReferenceDecision {
  if (p.attempts >= policy.maxAttempts) return { giveUp: true };
  if (p.now.getTime() - p.pendingSince.getTime() >= policy.ttlMs) return { giveUp: true };
  const delay = Math.min(policy.baseDelayMs * policy.factor ** p.attempts, policy.maxDelayMs);
  return { retryAt: new Date(p.now.getTime() + delay) };
}

/** When a transaction that just became PENDING_REFERENCE is first retried: the delay for zero attempts. */
export function firstRetryAt(now: Date, policy: PendingReferencePolicy = DEFAULT_PENDING_REFERENCE_POLICY): Date {
  const decision = nextPendingReferenceAttempt({ attempts: 0, pendingSince: now, now }, policy);
  if (!('retryAt' in decision)) throw new Error('a transaction that just became pending always has a first retry');
  return decision.retryAt;
}
