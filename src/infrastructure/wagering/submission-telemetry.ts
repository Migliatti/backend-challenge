import type { SubmissionObserver, SubmissionResult, SubmissionTrace } from '../../application/wagering/wager-submission';
import { WageringError } from '../../domain/wagering/failure-code';
import { isLockConflict } from '../database/sqlstate';
import { log } from '../observability/logger';
import { metrics } from '../observability/metrics';
import { classifyInfraError } from './infra-error';

/**
 * Metrics and structured logs for the submission path, shared by the use case (outcomes of a submission) and
 * the HTTP and SQS adapters (errors they raise before a submission exists, such as an invalid payload).
 */
export const submissionTelemetry: SubmissionObserver = {
  resolved(r: SubmissionResult, t) {
    metrics.observe('wager_processing_latency_ms', t.durationMs);
    if (r.idempotentReplay) metrics.inc('wager_duplicates_total');
    else metrics.inc('wager_transactions_total', { status: r.status });
    log('info', r.idempotentReplay ? 'wager.duplicate' : 'wager.processed', {
      correlationId: t.correlationId, messageId: t.messageId, transactionId: r.transactionId, walletId: t.walletId,
      providerId: t.providerId, status: r.status, failureCode: r.failureCode, durationMs: t.durationMs,
    });
  },

  failed(error: unknown, t: SubmissionTrace) {
    if (isLockConflict(error)) metrics.inc('wager_lock_conflicts_total');
    const code = error instanceof WageringError ? error.code : classifyInfraError(error).code;
    metrics.inc('wager_errors_total', { failureCode: code });
    log(error instanceof WageringError ? 'warn' : 'error', 'wager.failed', { ...t, failureCode: code });
  },
};
