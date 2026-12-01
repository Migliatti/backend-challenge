import { ProviderAuthGuard } from '../auth/provider-auth.guard';
import { Body, Controller, Headers, HttpException, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { WagerTransactionStatus } from '../../domain/wallet/wager-transaction';
import { HTTP_STATUS_BY_OUTCOME, OutcomeClass, WageringError } from '../../domain/wagering/failure-code';
import { setLogContext } from '../../infrastructure/observability/correlation';
import { WageringRepository, type SubmissionResult } from '../../infrastructure/wagering/wagering.repository';
import { classifyInfraError } from '../../infrastructure/wagering/infra-error';
import { recordError, recordOutcome } from '../../infrastructure/wagering/wagering.outcome';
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
    try {
      const tx = parseTransaction(key, body);
      setLogContext({ walletId: tx.walletId, providerId: tx.providerId });
      const result = await this.repo.submitTransaction(tx, new Date());
      // The transaction id is the stored one: an idempotent replay returns the original, not tx.id.
      setLogContext({ transactionId: result.transactionId });
      recordOutcome(result, tx, { channel: 'http' }, started);
      res.status(HTTP_STATUS_BY_TX_STATUS[result.status]);
      return view(result);
    } catch (err) {
      recordError(err, { channel: 'http' });
      const http = toHttp(err);
      // Transient (503): nothing was persisted, so the provider may resend the same key after this delay.
      if (http.getStatus() === HTTP_STATUS_BY_OUTCOME[OutcomeClass.TransientFailure]) {
        res.setHeader('Retry-After', String(RETRY_AFTER_SECONDS));
      }
      throw http;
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

function toHttp(err: unknown): HttpException {
  const e = err instanceof WageringError ? err : classifyInfraError(err);
  return new HttpException({ failureCode: e.code, message: e.message }, e.httpStatus);
}

export { classifyInfraError };
