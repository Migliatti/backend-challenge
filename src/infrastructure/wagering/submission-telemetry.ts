import type { SubmissionObserver } from '../../application/wagering/wager-submission';
import { recordError, recordOutcome } from './wagering.outcome';

/**
 * The Wager Submission use case reports its outcomes here, and this adapter hands them to the same functions
 * the PENDING_REFERENCE worker uses (wagering.outcome.ts), so a submission moves the same series and writes the
 * same log line whichever path produced it. Nothing is recorded anywhere else on the submission path.
 */
export const submissionTelemetry: SubmissionObserver = {
  resolved(result, tx, trace) {
    recordOutcome(result, tx, { channel: trace.channel }, trace.startedAt);
  },
  failed(error, trace) {
    recordError(error, { channel: trace.channel });
  },
};
