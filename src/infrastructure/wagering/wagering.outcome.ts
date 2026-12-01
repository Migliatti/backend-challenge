import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import { FailureCode, WageringError } from '../../domain/wagering/failure-code';
import { log } from '../observability/logger';
import { errorClassOf, levelFor } from '../observability/error-class';
import { metrics, type Channel } from '../observability/metrics';
import { isLockConflict } from '../database/sqlstate';
import type { SubmissionResult } from './wagering.repository';
import { classifyInfraError } from './infra-error';

/**
 * Metrics and the structured log of a resolved submission or a failed one. Every channel that
 * resolves a Wager Transaction (HTTP, the SQS consumer, the PENDING_REFERENCE worker) goes through
 * these, so the same outcome moves the same series whichever channel produced it.
 */
export interface OutcomeContext {
  channel: Channel;
}

/** Metrics + structured log for a resolved submission. Ids of the unit of work come from the log context. */
export function recordOutcome(r: SubmissionResult, tx: WagerTransaction, ctx: OutcomeContext, startedAt: number): void {
  const durationMs = Math.round(performance.now() - startedAt);
  metrics.wagerProcessingDuration.observe({ channel: ctx.channel, kind: tx.kind }, durationMs / 1000);
  if (r.idempotentReplay) {
    metrics.idempotentReplays.inc({ channel: ctx.channel });
    // On the queue path a replay is a message the inbox or the idempotency key had already seen.
    if (ctx.channel === 'sqs') metrics.inboxDuplicates.inc({ channel: ctx.channel });
  } else {
    metrics.wagerTransactions.inc({
      channel: ctx.channel, kind: tx.kind, status: r.status, failure_code: r.failureCode ?? '',
    });
  }
  log('info', r.idempotentReplay ? 'wager.duplicate' : 'wager.processed', {
    channel: ctx.channel, kind: tx.kind, transactionId: r.transactionId, walletId: tx.walletId, providerId: tx.providerId,
    status: r.status, failureCode: r.failureCode, durationMs,
  });
}

/** The failure code a thrown error is reported with: domain errors carry theirs, anything else is classified. */
export function failureCodeOf(err: unknown): FailureCode {
  return err instanceof WageringError ? err.code : classifyInfraError(err).code;
}

/** Metrics + structured log for a submission that failed without a Wager Transaction result. */
export function recordError(err: unknown, ctx: OutcomeContext): void {
  const code = failureCodeOf(err);
  if (isLockConflict(err)) metrics.walletLockTimeouts.inc({ channel: ctx.channel });
  if (code === FailureCode.IdempotencyConflict) metrics.idempotencyConflicts.inc({ channel: ctx.channel });
  metrics.wagerErrors.inc({ channel: ctx.channel, failure_code: code });
  const errorClass = errorClassOf(err);
  log(levelFor(errorClass), 'wager.failed', { channel: ctx.channel, failureCode: code, errorClass });
}
