import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Body, Controller, Headers, HttpException, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { WagerTransaction } from '../../domain/wallet/wager-transaction';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { HTTP_STATUS_BY_OUTCOME, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import type { SubmissionResult } from '../../application/wagering/wager-submission';
import { setLogContext } from '../../infrastructure/observability/correlation';
import { WageringRepository } from '../../infrastructure/wagering/wagering.repository';
import { classifyInfraError } from '../../infrastructure/wagering/infra-error';
import { recordError } from '../../infrastructure/wagering/wagering.outcome';
import { parseTransaction } from './wagering.parse';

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

/**
 * HTTP adapter of Wager Submission: parses the request, calls the use case, maps the result or the error to a
 * status. Metrics and the log of a submission come from the use case's observer; only a request that fails to
 * parse (which never reaches the use case) is recorded here.
 */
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
    const started = performance.now();
    let tx: WagerTransaction;
    try {
      tx = parseTransaction(key, body);
    } catch (err) {
      recordError(err, { channel: 'http' });
      throw httpFailure(err, res);
    }
    setLogContext({ walletId: tx.walletId, providerId: tx.providerId });
    try {
      const result = await this.repo.submitTransaction(tx, new Date(), undefined, { startedAt: started });
      // The transaction id is the stored one: an idempotent replay returns the original, not tx.id.
      setLogContext({ transactionId: result.transactionId });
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
