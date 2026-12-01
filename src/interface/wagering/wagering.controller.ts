import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Body, Controller, Headers, HttpException, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { WagerTransaction, WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { HTTP_STATUS_BY_OUTCOME, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import type { SubmissionResult } from '../../application/wagering/wager-submission';
import { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { classifyInfraError } from '../../infrastructure/wagering/infra-error';
import { submissionTelemetry } from '../../infrastructure/wagering/submission-telemetry';
import { parseTransaction } from './transaction-parser';

/** Re-exported so existing importers keep working; the consumer imports from transaction-parser directly. */
export { parseTransaction };

/** Single status map for transaction results; errors use httpStatusForFailure. */
export const HTTP_STATUS_BY_TX_STATUS: Readonly<Record<WagerTransactionStatus, number>> = Object.freeze({
  [WagerTransactionStatus.Processed]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Processed],
  [WagerTransactionStatus.Pending]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Pending],
  [WagerTransactionStatus.PendingReference]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.Pending],
  [WagerTransactionStatus.Rejected]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.BusinessRejection],
  [WagerTransactionStatus.Failed]: HTTP_STATUS_BY_OUTCOME[OutcomeClass.PermanentFailure],
});

/** Advisory delay sent with every transient 503 (ticket #24). */
export const RETRY_AFTER_SECONDS = 1;

@UseGuards(ProviderAuthGuard)
@Controller('wagering/transactions')
export class WageringController {
  constructor(private readonly repo: WageringRepository) {}

  @Post()
  async submit(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const startedAt = performance.now();
    let tx: WagerTransaction;
    try {
      tx = parseTransaction(key, body);
    } catch (err) {
      submissionTelemetry.failed(err, { correlationId: key });
      throw httpFailure(err, res);
    }
    try {
      const result = await this.repo.submitTransaction(tx, new Date(), undefined, { startedAt });
      res.status(HTTP_STATUS_BY_TX_STATUS[result.status]);
      return view(result);
    } catch (err) {
      throw httpFailure(err, res);
    }
  }
}

function view(r: SubmissionResult) {
  return {
    transactionId: r.transactionId,
    status: r.status,
    balance: r.balance?.toJSON() ?? null,
    ...(r.failureCode ? { failureCode: r.failureCode } : {}),
    idempotentReplay: r.idempotentReplay,
  };
}

/** The HTTP answer for an error: its outcome's status, and Retry-After on a transient 503. */
function httpFailure(err: unknown, res: Response): HttpException {
  const e = err instanceof WageringError ? err : classifyInfraError(err);
  // Transient (503): nothing was persisted, so the provider may resend the same key after this delay.
  if (e.httpStatus === HTTP_STATUS_BY_OUTCOME[OutcomeClass.TransientFailure]) {
    res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
  }
  return new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
}
