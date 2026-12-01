import { Inject, Injectable } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../config';
import { APP_CONFIG } from '../../tokens';
import {
  WagerSubmission, type InboxReceipt, type SubmissionCall, type SubmissionResult,
} from '../../application/wagering/wager-submission';
import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import { PostgresWagerSubmissionStore } from './wager-submission.store';
import { submissionTelemetry } from './submission-telemetry';

export type { InboxReceipt, SubmissionCall, SubmissionResult } from '../../application/wagering/wager-submission';

/**
 * Entry point the HTTP controller, the SQS consumer and the integration tests use to submit a wager transaction.
 * It only wires the Wager Submission use case to the Postgres store and the telemetry; the policy (replay,
 * in-flight, FAILED) is in the use case and the SQL is in the store.
 */
@Injectable()
export class WageringRepository {
  private readonly submission: WagerSubmission;

  constructor(
    orm: MikroORM,
    @Inject(APP_CONFIG) config: Pick<AppConfig, 'wagerLockTimeoutMs' | 'pendingReferencePolicy'>,
  ) {
    this.submission = new WagerSubmission(
      new PostgresWagerSubmissionStore(orm, config.wagerLockTimeoutMs),
      submissionTelemetry,
      { pendingPolicy: config.pendingReferencePolicy },
    );
  }

  submitTransaction(
    tx: WagerTransaction, now: Date, inbox?: InboxReceipt, call?: SubmissionCall,
  ): Promise<SubmissionResult> {
    return this.submission.submitTransaction(tx, now, inbox, call);
  }
}
