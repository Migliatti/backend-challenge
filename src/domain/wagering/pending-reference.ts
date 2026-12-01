/**
 * Retry policy for PENDING_REFERENCE reversals (README 7.1).
 *
 * Exponential backoff 1s, 2s, 4s ... capped at 60s, at most 12 attempts and a
 * 15 min TTL from the moment the transaction became pending, whichever comes
 * first. Rationale:
 * out-of-order delivery between a BET and its REFUND/ROLLBACK is normally a
 * matter of seconds (queue reordering, provider retries); 12 attempts cover
 * ~6.5 min of backoff and the TTL bounds how long the provider waits for a
 * terminal answer. After that the reference is treated as non-existent and the
 * reversal is REJECTED with REFERENCE_NOT_FOUND (the provider may resend).
 */
export const PENDING_REFERENCE_POLICY = Object.freeze({
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
  maxAttempts: 12,
  ttlMs: 15 * 60_000,
});

export type PendingReferenceDecision = { retryAt: Date } | { giveUp: true };

/** `attempts` = reprocessing attempts already made (0 right after the first submission). */
export function nextPendingReferenceAttempt(p: {
  attempts: number;
  pendingSince: Date;
  now: Date;
}, policy = PENDING_REFERENCE_POLICY): PendingReferenceDecision {
  if (p.attempts >= policy.maxAttempts) return { giveUp: true };
  if (p.now.getTime() - p.pendingSince.getTime() >= policy.ttlMs) return { giveUp: true };
  const delay = Math.min(policy.baseDelayMs * 2 ** p.attempts, policy.maxDelayMs);
  return { retryAt: new Date(p.now.getTime() + delay) };
}

/** When a transaction that just became PENDING_REFERENCE is first retried: the delay for zero attempts. */
export function firstRetryAt(now: Date, policy = PENDING_REFERENCE_POLICY): Date {
  const decision = nextPendingReferenceAttempt({ attempts: 0, pendingSince: now, now }, policy);
  if (!('retryAt' in decision)) throw new Error('a transaction that just became pending always has a first retry');
  return decision.retryAt;
}
